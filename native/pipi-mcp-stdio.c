/*
 * Zero-dependency C99 stdio-to-HTTP MCP proxy (`native/pipi-mcp-stdio.c`).
 *
 * Protocol-equivalent native replacement for `sidecar/pipi-mcp-stdio.mjs`:
 * - Reads `PIPI_ORCHESTRATOR_URL` (http://host[:port][/path]) and `PIPI_ORCHESTRATOR_TOKEN`.
 * - Reads stdin framed strictly on LF (`\n`), stripping an optional trailing `\r`.
 * - Ignores blank lines, invalid JSON, non-object JSON, and JSON-RPC notifications without `id`.
 * - Forwards requests over HTTP/1.1 Keep-Alive (reconnecting once on stale socket).
 * - Decodes Content-Length, Transfer-Encoding: chunked, and Connection: close responses.
 * - Emits trimmed single-line response + `\n` and flushes stdout; on transport/HTTP error
 *   emits JSON-RPC -32000 preserving the exact raw JSON `id` token.
 * - Exits 0 cleanly on stdin EOF.
 */

#if !defined(_WIN32) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L
#endif

#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <fcntl.h>
#include <io.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#pragma comment(lib, "ws2_32.lib")
typedef SOCKET sock_t;
#define INVALID_SOCK INVALID_SOCKET
#define SOCK_CLOSE(s) closesocket(s)
typedef ptrdiff_t ssize_t;
#else
#include <arpa/inet.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>
typedef int sock_t;
#define INVALID_SOCK (-1)
#define SOCK_CLOSE(s) close(s)
#endif

#define STDIN_CHUNK_SIZE 16384
#define CONN_RBUF_SIZE 16384
#define BUF_SHRINK_THRESHOLD (256 * 1024)
#define MAX_JSON_DEPTH 512

/* ── Dynamic byte buffer ─────────────────────────────────────────────────── */

typedef struct {
  char *data;
  size_t len;
  size_t cap;
} Buf;

static bool buf_reserve(Buf *b, size_t extra) {
  if (extra > SIZE_MAX - b->len - 1) return false;
  size_t need = b->len + extra + 1;
  if (need <= b->cap) return true;
  size_t cap = b->cap ? b->cap : 4096;
  while (cap < need) {
    if (cap > SIZE_MAX / 2) {
      cap = need;
      break;
    }
    cap *= 2;
  }
  char *next = (char *)realloc(b->data, cap);
  if (!next) return false;
  b->data = next;
  b->cap = cap;
  return true;
}

static bool buf_append(Buf *b, const char *src, size_t n) {
  if (n == 0) return true;
  if (!buf_reserve(b, n)) return false;
  memcpy(b->data + b->len, src, n);
  b->len += n;
  b->data[b->len] = '\0';
  return true;
}

static bool buf_append_str(Buf *b, const char *s) {
  return buf_append(b, s, strlen(s));
}

static bool buf_append_char(Buf *b, char c) {
  if (!buf_reserve(b, 1)) return false;
  b->data[b->len++] = c;
  b->data[b->len] = '\0';
  return true;
}

static void buf_reset(Buf *b) {
  if (b->cap > BUF_SHRINK_THRESHOLD) {
    free(b->data);
    b->data = NULL;
    b->cap = 0;
  }
  b->len = 0;
  if (b->data) b->data[0] = '\0';
}

static void buf_free(Buf *b) {
  free(b->data);
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
}

/* ── ASCII helpers ───────────────────────────────────────────────────────── */

static bool is_json_ws(unsigned char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

static bool ascii_ieq_n(const char *a, const char *b, size_t n) {
  for (size_t i = 0; i < n; i++) {
    if (tolower((unsigned char)a[i]) != tolower((unsigned char)b[i])) return false;
  }
  return true;
}

static bool ascii_contains_ci(const char *haystack, size_t hlen, const char *needle) {
  size_t nlen = strlen(needle);
  if (nlen == 0 || nlen > hlen) return false;
  for (size_t i = 0; i + nlen <= hlen; i++) {
    if (ascii_ieq_n(haystack + i, needle, nlen)) return true;
  }
  return false;
}

static void trim_ascii_slice(const char *s, size_t len, const char **out_start, size_t *out_len) {
  size_t start = 0;
  while (start < len && is_json_ws((unsigned char)s[start])) start++;
  size_t end = len;
  while (end > start && is_json_ws((unsigned char)s[end - 1])) end--;
  *out_start = s + start;
  *out_len = end - start;
}

/* ── Strict RFC 8259 JSON scanner + top-level `id` / `jsonrpc` detector ─── */

typedef struct {
  const char *s;
  size_t len;
  size_t pos;
  int depth;
  bool capture_top;
  bool has_id;
  size_t id_start;
  size_t id_end;
  bool has_jsonrpc;
} JsonScanner;

static void json_skip_ws(JsonScanner *j) {
  while (j->pos < j->len && is_json_ws((unsigned char)j->s[j->pos])) j->pos++;
}

static bool is_hex(unsigned char c) {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static bool json_parse_string(JsonScanner *j, size_t *out_start, size_t *out_end) {
  if (j->pos >= j->len || j->s[j->pos] != '"') return false;
  if (out_start) *out_start = j->pos;
  j->pos++;
  while (j->pos < j->len) {
    unsigned char c = (unsigned char)j->s[j->pos++];
    if (c == '"') {
      if (out_end) *out_end = j->pos;
      return true;
    }
    if (c < 0x20) return false;
    if (c == '\\') {
      if (j->pos >= j->len) return false;
      unsigned char e = (unsigned char)j->s[j->pos++];
      switch (e) {
        case '"':
        case '\\':
        case '/':
        case 'b':
        case 'f':
        case 'n':
        case 'r':
        case 't':
          break;
        case 'u':
          if (j->pos + 4 > j->len) return false;
          for (int k = 0; k < 4; k++) {
            if (!is_hex((unsigned char)j->s[j->pos + (size_t)k])) return false;
          }
          j->pos += 4;
          break;
        default:
          return false;
      }
    }
  }
  return false;
}

static bool json_key_equals(const char *s, size_t start, size_t end, const char *target) {
  /* s[start..end) includes surrounding double quotes. */
  if (end < start + 2) return false;
  size_t tlen = strlen(target);
  size_t p = start + 1;
  size_t lim = end - 1;
  size_t ti = 0;
  while (p < lim) {
    if (ti >= tlen) return false;
    char ch = s[p++];
    if (ch == '\\') {
      if (p >= lim) return false;
      char e = s[p++];
      if (e == 'u') {
        if (p + 4 > lim) return false;
        unsigned int code = 0;
        for (int k = 0; k < 4; k++) {
          unsigned char h = (unsigned char)s[p++];
          code <<= 4;
          if (h >= '0' && h <= '9') code |= (unsigned int)(h - '0');
          else if (h >= 'a' && h <= 'f') code |= (unsigned int)(h - 'a' + 10);
          else code |= (unsigned int)(h - 'A' + 10);
        }
        if (code > 0x7F || (char)code != target[ti++]) return false;
      } else {
        char decoded = e;
        if (e == 'b') decoded = '\b';
        else if (e == 'f') decoded = '\f';
        else if (e == 'n') decoded = '\n';
        else if (e == 'r') decoded = '\r';
        else if (e == 't') decoded = '\t';
        if (decoded != target[ti++]) return false;
      }
    } else {
      if (ch != target[ti++]) return false;
    }
  }
  return ti == tlen;
}

static bool json_parse_number(JsonScanner *j) {
  if (j->pos < j->len && j->s[j->pos] == '-') j->pos++;
  if (j->pos >= j->len) return false;
  if (j->s[j->pos] == '0') {
    j->pos++;
  } else if (j->s[j->pos] >= '1' && j->s[j->pos] <= '9') {
    j->pos++;
    while (j->pos < j->len && j->s[j->pos] >= '0' && j->s[j->pos] <= '9') j->pos++;
  } else {
    return false;
  }
  if (j->pos < j->len && j->s[j->pos] == '.') {
    j->pos++;
    if (j->pos >= j->len || j->s[j->pos] < '0' || j->s[j->pos] > '9') return false;
    while (j->pos < j->len && j->s[j->pos] >= '0' && j->s[j->pos] <= '9') j->pos++;
  }
  if (j->pos < j->len && (j->s[j->pos] == 'e' || j->s[j->pos] == 'E')) {
    j->pos++;
    if (j->pos < j->len && (j->s[j->pos] == '+' || j->s[j->pos] == '-')) j->pos++;
    if (j->pos >= j->len || j->s[j->pos] < '0' || j->s[j->pos] > '9') return false;
    while (j->pos < j->len && j->s[j->pos] >= '0' && j->s[j->pos] <= '9') j->pos++;
  }
  return true;
}

static bool json_parse_value(JsonScanner *j);

static bool json_parse_array(JsonScanner *j) {
  if (j->depth >= MAX_JSON_DEPTH) return false;
  j->depth++;
  j->pos++; /* '[' */
  json_skip_ws(j);
  if (j->pos < j->len && j->s[j->pos] == ']') {
    j->pos++;
    j->depth--;
    return true;
  }
  for (;;) {
    json_skip_ws(j);
    if (!json_parse_value(j)) return false;
    json_skip_ws(j);
    if (j->pos >= j->len) return false;
    if (j->s[j->pos] == ']') {
      j->pos++;
      j->depth--;
      return true;
    }
    if (j->s[j->pos] != ',') return false;
    j->pos++;
  }
}

static bool json_parse_object(JsonScanner *j) {
  if (j->depth >= MAX_JSON_DEPTH) return false;
  bool is_root = (j->depth == 0 && j->capture_top);
  j->depth++;
  j->pos++; /* '{' */
  json_skip_ws(j);
  if (j->pos < j->len && j->s[j->pos] == '}') {
    j->pos++;
    j->depth--;
    return true;
  }
  for (;;) {
    json_skip_ws(j);
    size_t kstart = 0, kend = 0;
    if (!json_parse_string(j, &kstart, &kend)) return false;
    json_skip_ws(j);
    if (j->pos >= j->len || j->s[j->pos] != ':') return false;
    j->pos++;
    json_skip_ws(j);
    size_t vstart = j->pos;
    if (!json_parse_value(j)) return false;
    size_t vend = j->pos;
    if (is_root) {
      if (json_key_equals(j->s, kstart, kend, "id")) {
        j->has_id = true;
        j->id_start = vstart;
        j->id_end = vend;
      } else if (json_key_equals(j->s, kstart, kend, "jsonrpc")) {
        j->has_jsonrpc = true;
      }
    }
    json_skip_ws(j);
    if (j->pos >= j->len) return false;
    if (j->s[j->pos] == '}') {
      j->pos++;
      j->depth--;
      return true;
    }
    if (j->s[j->pos] != ',') return false;
    j->pos++;
  }
}

static bool json_parse_value(JsonScanner *j) {
  if (j->pos >= j->len) return false;
  char c = j->s[j->pos];
  if (c == '{') return json_parse_object(j);
  if (c == '[') return json_parse_array(j);
  if (c == '"') return json_parse_string(j, NULL, NULL);
  if (c == '-' || (c >= '0' && c <= '9')) return json_parse_number(j);
  if (j->pos + 4 <= j->len && memcmp(j->s + j->pos, "true", 4) == 0) {
    j->pos += 4;
    return true;
  }
  if (j->pos + 5 <= j->len && memcmp(j->s + j->pos, "false", 5) == 0) {
    j->pos += 5;
    return true;
  }
  if (j->pos + 4 <= j->len && memcmp(j->s + j->pos, "null", 4) == 0) {
    j->pos += 4;
    return true;
  }
  return false;
}

typedef struct {
  bool valid;
  bool is_object;
  bool has_id;
  bool has_jsonrpc;
  size_t id_start;
  size_t id_end;
} JsonScanResult;

static JsonScanResult json_scan(const char *s, size_t len) {
  JsonScanResult res;
  memset(&res, 0, sizeof(res));
  JsonScanner j;
  memset(&j, 0, sizeof(j));
  j.s = s;
  j.len = len;
  j.capture_top = true;
  json_skip_ws(&j);
  if (j.pos >= j.len) return res;
  res.is_object = (j.s[j.pos] == '{');
  if (!json_parse_value(&j)) return res;
  json_skip_ws(&j);
  if (j.pos != j.len) return res;
  res.valid = true;
  res.has_id = j.has_id;
  res.has_jsonrpc = j.has_jsonrpc;
  res.id_start = j.id_start;
  res.id_end = j.id_end;
  return res;
}

/* ── JSON error emitter ──────────────────────────────────────────────────── */

static void emit_jsonrpc_error(const char *raw_id, size_t raw_id_len, const char *message) {
  Buf out = {0};
  if (!buf_append_str(&out, "{\"jsonrpc\":\"2.0\",\"id\":")) goto cleanup;
  if (!buf_append(&out, raw_id, raw_id_len)) goto cleanup;
  if (!buf_append_str(&out, ",\"error\":{\"code\":-32000,\"message\":\"")) goto cleanup;
  for (const unsigned char *p = (const unsigned char *)message; *p; p++) {
    unsigned char c = *p;
    switch (c) {
      case '"':
        if (!buf_append_str(&out, "\\\"")) goto cleanup;
        break;
      case '\\':
        if (!buf_append_str(&out, "\\\\")) goto cleanup;
        break;
      case '\b':
        if (!buf_append_str(&out, "\\b")) goto cleanup;
        break;
      case '\f':
        if (!buf_append_str(&out, "\\f")) goto cleanup;
        break;
      case '\n':
        if (!buf_append_str(&out, "\\n")) goto cleanup;
        break;
      case '\r':
        if (!buf_append_str(&out, "\\r")) goto cleanup;
        break;
      case '\t':
        if (!buf_append_str(&out, "\\t")) goto cleanup;
        break;
      default:
        if (c < 0x20) {
          char esc[7];
          snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)c);
          if (!buf_append_str(&out, esc)) goto cleanup;
        } else {
          if (!buf_append_char(&out, (char)c)) goto cleanup;
        }
        break;
    }
  }
  if (!buf_append_str(&out, "\"}}\n")) goto cleanup;
  fwrite(out.data, 1, out.len, stdout);
  fflush(stdout);
cleanup:
  buf_free(&out);
}

/* ── URL parser ──────────────────────────────────────────────────────────── */

typedef struct {
  bool valid;
  char host[256];
  char port[16];
  char host_header[280];
  char *path;
} ParsedUrl;

static bool parse_http_url(const char *raw, ParsedUrl *u) {
  memset(u, 0, sizeof(*u));
  if (!raw || strncmp(raw, "http://", 7) != 0) return false;
  const char *p = raw + 7;
  if (*p == '\0') return false;

  const char *host_start = p;
  const char *host_end = NULL;
  bool is_ipv6 = false;

  if (*p == '[') {
    is_ipv6 = true;
    host_start = p + 1;
    const char *rb = strchr(host_start, ']');
    if (!rb || rb == host_start) return false;
    host_end = rb;
    p = rb + 1;
  } else {
    while (*p && *p != ':' && *p != '/' && *p != '?') p++;
    host_end = p;
    if (host_end == host_start) return false;
  }

  size_t host_len = (size_t)(host_end - host_start);
  if (host_len >= sizeof(u->host)) return false;
  memcpy(u->host, host_start, host_len);
  u->host[host_len] = '\0';

  bool explicit_port = false;
  if (*p == ':') {
    p++;
    const char *port_start = p;
    while (*p && *p != '/' && *p != '?') {
      if (!isdigit((unsigned char)*p)) return false;
      p++;
    }
    size_t port_len = (size_t)(p - port_start);
    if (port_len == 0 || port_len >= sizeof(u->port)) return false;
    memcpy(u->port, port_start, port_len);
    u->port[port_len] = '\0';
    unsigned long port_num = strtoul(u->port, NULL, 10);
    if (port_num == 0 || port_num > 65535) return false;
    explicit_port = true;
  } else {
    strcpy(u->port, "80");
  }

  if (is_ipv6) {
    if (explicit_port) snprintf(u->host_header, sizeof(u->host_header), "[%s]:%s", u->host, u->port);
    else snprintf(u->host_header, sizeof(u->host_header), "[%s]", u->host);
  } else {
    if (explicit_port) snprintf(u->host_header, sizeof(u->host_header), "%s:%s", u->host, u->port);
    else snprintf(u->host_header, sizeof(u->host_header), "%s", u->host);
  }

  if (*p == '\0') {
    u->path = strdup("/");
  } else if (*p == '?') {
    size_t qlen = strlen(p);
    u->path = (char *)malloc(qlen + 2);
    if (u->path) {
      u->path[0] = '/';
      memcpy(u->path + 1, p, qlen + 1);
    }
  } else {
    u->path = strdup(p);
  }
  if (!u->path) return false;
  u->valid = true;
  return true;
}

static void free_parsed_url(ParsedUrl *u) {
  free(u->path);
  u->path = NULL;
  u->valid = false;
}

/* ── HTTP/1.1 Keep-Alive client ──────────────────────────────────────────── */

typedef struct {
  sock_t fd;
  char rbuf[CONN_RBUF_SIZE];
  size_t rpos;
  size_t rlen;
} HttpConn;

static void conn_close(HttpConn *c) {
  if (c->fd != INVALID_SOCK) {
    SOCK_CLOSE(c->fd);
    c->fd = INVALID_SOCK;
  }
  c->rpos = 0;
  c->rlen = 0;
}

static bool conn_connect(HttpConn *c, const ParsedUrl *u, char *errbuf, size_t errcap) {
  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo *res = NULL;
  int gai = getaddrinfo(u->host, u->port, &hints, &res);
  if (gai != 0 || !res) {
    snprintf(errbuf, errcap, "getaddrinfo failed for %s:%s", u->host, u->port);
    return false;
  }

  sock_t fd = INVALID_SOCK;
  int last_err = 0;
  for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
    fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (fd == INVALID_SOCK) {
      last_err = errno;
      continue;
    }
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof(one));
#ifdef SO_NOSIGPIPE
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, (const char *)&one, sizeof(one));
#endif
    if (connect(fd, ai->ai_addr, (int)ai->ai_addrlen) == 0) {
      break;
    }
    last_err = errno;
    SOCK_CLOSE(fd);
    fd = INVALID_SOCK;
  }
  freeaddrinfo(res);

  if (fd == INVALID_SOCK) {
    snprintf(errbuf, errcap, "connect %s:%s failed (%s)", u->host, u->port, last_err ? strerror(last_err) : "connection refused");
    return false;
  }

  c->fd = fd;
  c->rpos = 0;
  c->rlen = 0;
  return true;
}

static bool conn_send_all(HttpConn *c, const char *data, size_t len) {
  size_t off = 0;
  while (off < len) {
#ifdef _WIN32
    int chunk = (len - off > (size_t)INT_MAX) ? INT_MAX : (int)(len - off);
    int n = send(c->fd, data + off, chunk, 0);
    if (n <= 0) return false;
    off += (size_t)n;
#else
    ssize_t n = send(c->fd, data + off, len - off, 0);
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (n == 0) return false;
    off += (size_t)n;
#endif
  }
  return true;
}

/* Returns >0 bytes read, 0 on EOF, -1 on error. */
static ssize_t conn_fill(HttpConn *c) {
  c->rpos = 0;
  c->rlen = 0;
  for (;;) {
#ifdef _WIN32
    int n = recv(c->fd, c->rbuf, (int)sizeof(c->rbuf), 0);
    if (n < 0) return -1;
    c->rlen = (size_t)n;
    return (ssize_t)n;
#else
    ssize_t n = recv(c->fd, c->rbuf, sizeof(c->rbuf), 0);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    c->rlen = (size_t)n;
    return n;
#endif
  }
}

/* Reads one CRLF-or-LF terminated line into `out` (strips trailing \r\n or \n).
 * Returns 1 on line read, 0 on clean EOF before any bytes, -1 on error/premature EOF. */
static int conn_read_line(HttpConn *c, Buf *out) {
  out->len = 0;
  if (out->data) out->data[0] = '\0';
  bool saw_any = false;
  for (;;) {
    if (c->rpos < c->rlen) {
      const char *start = c->rbuf + c->rpos;
      size_t avail = c->rlen - c->rpos;
      const char *nl = (const char *)memchr(start, '\n', avail);
      if (nl) {
        size_t take = (size_t)(nl - start);
        if (!buf_append(out, start, take)) return -1;
        c->rpos += take + 1;
        if (out->len > 0 && out->data[out->len - 1] == '\r') {
          out->len--;
          out->data[out->len] = '\0';
        }
        return 1;
      }
      if (!buf_append(out, start, avail)) return -1;
      c->rpos = c->rlen;
      saw_any = true;
    }
    ssize_t n = conn_fill(c);
    if (n < 0) return -1;
    if (n == 0) return saw_any ? -1 : 0;
  }
}

static bool conn_read_exact(HttpConn *c, Buf *out, size_t count) {
  if (!buf_reserve(out, count)) return false;
  size_t remaining = count;
  while (remaining > 0) {
    if (c->rpos < c->rlen) {
      size_t avail = c->rlen - c->rpos;
      size_t take = avail < remaining ? avail : remaining;
      memcpy(out->data + out->len, c->rbuf + c->rpos, take);
      out->len += take;
      out->data[out->len] = '\0';
      c->rpos += take;
      remaining -= take;
      continue;
    }
    ssize_t n = conn_fill(c);
    if (n <= 0) return false;
  }
  return true;
}

static bool conn_read_until_eof(HttpConn *c, Buf *out) {
  for (;;) {
    if (c->rpos < c->rlen) {
      if (!buf_append(out, c->rbuf + c->rpos, c->rlen - c->rpos)) return false;
      c->rpos = c->rlen;
    }
    ssize_t n = conn_fill(c);
    if (n < 0) return false;
    if (n == 0) return true;
  }
}

static bool parse_size_decimal(const char *s, size_t len, size_t *out) {
  const char *p = NULL;
  size_t plen = 0;
  trim_ascii_slice(s, len, &p, &plen);
  if (plen == 0) return false;
  size_t val = 0;
  for (size_t i = 0; i < plen; i++) {
    if (p[i] < '0' || p[i] > '9') return false;
    size_t d = (size_t)(p[i] - '0');
    if (val > (SIZE_MAX - d) / 10) return false;
    val = val * 10 + d;
  }
  *out = val;
  return true;
}

static bool parse_chunk_size_hex(const char *s, size_t len, size_t *out) {
  size_t i = 0;
  while (i < len && (s[i] == ' ' || s[i] == '\t')) i++;
  if (i >= len) return false;
  size_t val = 0;
  bool any = false;
  while (i < len) {
    unsigned char c = (unsigned char)s[i];
    size_t d = 0;
    if (c >= '0' && c <= '9') d = (size_t)(c - '0');
    else if (c >= 'a' && c <= 'f') d = (size_t)(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') d = (size_t)(c - 'A' + 10);
    else break;
    any = true;
    if (val > (SIZE_MAX - d) / 16) return false;
    val = val * 16 + d;
    i++;
  }
  if (!any) return false;
  while (i < len && (s[i] == ' ' || s[i] == '\t')) i++;
  if (i < len && s[i] != ';') return false;
  *out = val;
  return true;
}

static bool conn_read_chunked(HttpConn *c, Buf *body) {
  Buf line = {0};
  bool ok = false;
  for (;;) {
    int r = conn_read_line(c, &line);
    if (r <= 0) goto done;
    size_t chunk_len = 0;
    if (!parse_chunk_size_hex(line.data ? line.data : "", line.len, &chunk_len)) goto done;
    if (chunk_len == 0) {
      /* Consume optional trailer headers until blank line. */
      for (;;) {
        int tr = conn_read_line(c, &line);
        if (tr <= 0) goto done;
        if (line.len == 0) break;
      }
      ok = true;
      goto done;
    }
    if (!conn_read_exact(c, body, chunk_len)) goto done;
    /* Consume CRLF after chunk payload. */
    int sep = conn_read_line(c, &line);
    if (sep <= 0 || line.len != 0) goto done;
  }
done:
  buf_free(&line);
  return ok;
}

static bool http_post(
    HttpConn *conn,
    const ParsedUrl *url,
    const char *token,
    const char *req_body,
    size_t req_len,
    int *out_status,
    Buf *out_body,
    char *errbuf,
    size_t errcap) {
  if (!url->valid) {
    snprintf(errbuf, errcap, "invalid PIPI_ORCHESTRATOR_URL");
    return false;
  }

  Buf hdr = {0};
  Buf line = {0};
  bool ok = false;

  if (!buf_append_str(&hdr, "POST ") ||
      !buf_append_str(&hdr, url->path) ||
      !buf_append_str(&hdr, " HTTP/1.1\r\nHost: ") ||
      !buf_append_str(&hdr, url->host_header) ||
      !buf_append_str(&hdr, "\r\nContent-Type: application/json\r\nAuthorization: Bearer ") ||
      !buf_append_str(&hdr, token ? token : "") ||
      !buf_append_str(&hdr, "\r\nContent-Length: ")) {
    snprintf(errbuf, errcap, "out of memory building HTTP request");
    goto cleanup;
  }
  {
    char lenbuf[32];
    snprintf(lenbuf, sizeof(lenbuf), "%zu", req_len);
    if (!buf_append_str(&hdr, lenbuf) ||
        !buf_append_str(&hdr, "\r\nConnection: keep-alive\r\n\r\n")) {
      snprintf(errbuf, errcap, "out of memory building HTTP request");
      goto cleanup;
    }
  }

  for (int attempt = 0; attempt < 2; attempt++) {
    bool reused = (conn->fd != INVALID_SOCK);
    if (!reused) {
      if (!conn_connect(conn, url, errbuf, errcap)) goto cleanup;
    }

    if (!conn_send_all(conn, hdr.data, hdr.len) || !conn_send_all(conn, req_body, req_len)) {
      conn_close(conn);
      if (reused && attempt == 0) continue;
      snprintf(errbuf, errcap, "failed sending HTTP request");
      goto cleanup;
    }

    int status = 0;
    int http_minor = 1;
    bool chunked = false;
    bool has_cl = false;
    size_t content_length = 0;
    bool conn_close_hdr = false;
    bool conn_keep_alive_hdr = false;
    bool retry_stale = false;

    for (;;) {
      int sr = conn_read_line(conn, &line);
      if (sr <= 0) {
        conn_close(conn);
        if (sr == 0 && reused && attempt == 0) {
          retry_stale = true;
          break;
        }
        snprintf(errbuf, errcap, "connection closed before HTTP response");
        goto cleanup;
      }
      if (line.len < 12 || memcmp(line.data, "HTTP/1.", 7) != 0) {
        conn_close(conn);
        snprintf(errbuf, errcap, "malformed HTTP status line");
        goto cleanup;
      }
      http_minor = (line.data[7] == '0') ? 0 : 1;
      const char *sp = strchr(line.data, ' ');
      if (!sp) {
        conn_close(conn);
        snprintf(errbuf, errcap, "malformed HTTP status line");
        goto cleanup;
      }
      while (*sp == ' ') sp++;
      if (!isdigit((unsigned char)sp[0]) || !isdigit((unsigned char)sp[1]) || !isdigit((unsigned char)sp[2])) {
        conn_close(conn);
        snprintf(errbuf, errcap, "invalid HTTP status code");
        goto cleanup;
      }
      status = (sp[0] - '0') * 100 + (sp[1] - '0') * 10 + (sp[2] - '0');

      chunked = false;
      has_cl = false;
      content_length = 0;
      conn_close_hdr = false;
      conn_keep_alive_hdr = false;

      for (;;) {
        int hr = conn_read_line(conn, &line);
        if (hr <= 0) {
          conn_close(conn);
          snprintf(errbuf, errcap, "truncated HTTP headers");
          goto cleanup;
        }
        if (line.len == 0) break;
        const char *colon = (const char *)memchr(line.data, ':', line.len);
        if (!colon) continue;
        size_t nlen = (size_t)(colon - line.data);
        const char *val = colon + 1;
        size_t vlen = line.len - nlen - 1;
        if (nlen == 14 && ascii_ieq_n(line.data, "content-length", 14)) {
          if (parse_size_decimal(val, vlen, &content_length)) has_cl = true;
        } else if (nlen == 17 && ascii_ieq_n(line.data, "transfer-encoding", 17)) {
          if (ascii_contains_ci(val, vlen, "chunked")) chunked = true;
        } else if (nlen == 10 && ascii_ieq_n(line.data, "connection", 10)) {
          if (ascii_contains_ci(val, vlen, "close")) conn_close_hdr = true;
          if (ascii_contains_ci(val, vlen, "keep-alive")) conn_keep_alive_hdr = true;
        }
      }

      /* Skip 1xx interim responses (e.g. 100 Continue). */
      if (status >= 100 && status < 200) continue;
      break;
    }

    if (retry_stale) continue;

    out_body->len = 0;
    if (out_body->data) out_body->data[0] = '\0';

    bool body_ok = true;
    bool close_after = conn_close_hdr || (http_minor == 0 && !conn_keep_alive_hdr);
    if (status == 204 || status == 304) {
      body_ok = true;
    } else if (chunked) {
      body_ok = conn_read_chunked(conn, out_body);
    } else if (has_cl) {
      body_ok = conn_read_exact(conn, out_body, content_length);
    } else {
      body_ok = conn_read_until_eof(conn, out_body);
      close_after = true;
    }

    if (!body_ok) {
      conn_close(conn);
      snprintf(errbuf, errcap, "truncated HTTP response body");
      goto cleanup;
    }
    if (close_after) conn_close(conn);

    *out_status = status;
    ok = true;
    break;
  }

cleanup:
  buf_free(&hdr);
  buf_free(&line);
  return ok;
}

/* ── Request forwarding ──────────────────────────────────────────────────── */

static void handle_line(HttpConn *conn, const ParsedUrl *url, const char *token, const char *raw, size_t raw_len, Buf *resp_buf) {
  if (raw_len > 0 && raw[raw_len - 1] == '\r') raw_len--;
  const char *trimmed = NULL;
  size_t trimmed_len = 0;
  trim_ascii_slice(raw, raw_len, &trimmed, &trimmed_len);
  if (trimmed_len == 0) return;

  JsonScanResult scan = json_scan(trimmed, trimmed_len);
  if (!scan.valid || !scan.is_object || !scan.has_id) return;

  const char *raw_id = trimmed + scan.id_start;
  size_t raw_id_len = scan.id_end - scan.id_start;

  int status = 0;
  char errbuf[256] = {0};
  resp_buf->len = 0;
  if (resp_buf->data) resp_buf->data[0] = '\0';

  if (!http_post(conn, url, token, trimmed, trimmed_len, &status, resp_buf, errbuf, sizeof(errbuf))) {
    emit_jsonrpc_error(raw_id, raw_id_len, errbuf[0] ? errbuf : "HTTP transport error");
    buf_reset(resp_buf);
    return;
  }

  const char *body_trim = NULL;
  size_t body_len = 0;
  trim_ascii_slice(resp_buf->data ? resp_buf->data : "", resp_buf->len, &body_trim, &body_len);

  if (status >= 200 && status < 300) {
    if (body_len > 0) {
      fwrite(body_trim, 1, body_len, stdout);
      fputc('\n', stdout);
      fflush(stdout);
    }
  } else {
    JsonScanResult rscan = body_len > 0 ? json_scan(body_trim, body_len) : (JsonScanResult){0};
    if (rscan.valid && rscan.is_object && rscan.has_jsonrpc && rscan.has_id) {
      fwrite(body_trim, 1, body_len, stdout);
      fputc('\n', stdout);
      fflush(stdout);
    } else {
      char msg[320];
      if (body_len > 0) {
        size_t clip = body_len > 200 ? 200 : body_len;
        snprintf(msg, sizeof(msg), "HTTP %d: %.*s", status, (int)clip, body_trim);
      } else {
        snprintf(msg, sizeof(msg), "HTTP %d", status);
      }
      emit_jsonrpc_error(raw_id, raw_id_len, msg);
    }
  }

  buf_reset(resp_buf);
}

/* ── Main LF-framed stdin loop ───────────────────────────────────────────── */

int main(void) {
#ifdef _WIN32
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return 1;
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
#else
  signal(SIGPIPE, SIG_IGN);
#endif

  const char *endpoint = getenv("PIPI_ORCHESTRATOR_URL");
  const char *token = getenv("PIPI_ORCHESTRATOR_TOKEN");
  if (!token) token = "";

  ParsedUrl url;
  parse_http_url(endpoint ? endpoint : "", &url);

  HttpConn conn;
  conn.fd = INVALID_SOCK;
  conn.rpos = 0;
  conn.rlen = 0;

  Buf line_buf = {0};
  Buf resp_buf = {0};
  char chunk[STDIN_CHUNK_SIZE];

  for (;;) {
#ifdef _WIN32
    int n = _read(_fileno(stdin), chunk, (unsigned int)sizeof(chunk));
    if (n <= 0) break;
#else
    ssize_t n = read(STDIN_FILENO, chunk, sizeof(chunk));
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (n == 0) break;
#endif
    size_t off = 0;
    size_t total = (size_t)n;
    while (off < total) {
      const char *nl = (const char *)memchr(chunk + off, '\n', total - off);
      if (nl) {
        size_t part = (size_t)(nl - (chunk + off));
        if (!buf_append(&line_buf, chunk + off, part)) {
          buf_reset(&line_buf);
          off += part + 1;
          continue;
        }
        handle_line(&conn, &url, token, line_buf.data ? line_buf.data : "", line_buf.len, &resp_buf);
        buf_reset(&line_buf);
        off += part + 1;
      } else {
        if (!buf_append(&line_buf, chunk + off, total - off)) {
          buf_reset(&line_buf);
        }
        break;
      }
    }
  }

  conn_close(&conn);
  buf_free(&line_buf);
  buf_free(&resp_buf);
  free_parsed_url(&url);
#ifdef _WIN32
  WSACleanup();
#endif
  return 0;
}
