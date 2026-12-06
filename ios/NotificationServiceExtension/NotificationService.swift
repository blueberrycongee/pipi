import CryptoKit
import UserNotifications

/// Reference App Store implementation of pipi's encrypted-push service extension.
///
/// The byte contract matches `sidecar/push-crypto.mjs` exactly:
/// base64url(version byte || 96-bit nonce || AES-256-GCM ciphertext||tag), with
/// HKDF-SHA256(info: "pipi-push-v1", salt: SHA256("pipi-push-v1-domain-separation"))
/// and AAD "pipi-push-v1-envelope". Every failure falls back to the generic
/// relay-supplied notification; this extension must never crash.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?

    private let appGroup = "group.dev.pipi.app"
    private let keychainService = "app.pipi.push"
    private let hkdfInfo = Data("pipi-push-v1".utf8)
    private let hkdfSaltInput = Data("pipi-push-v1-domain-separation".utf8)
    private let aad = Data("pipi-push-v1-envelope".utf8)

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        self.contentHandler = contentHandler
        bestAttemptContent = (request.content.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
        guard let content = bestAttemptContent else {
            contentHandler(request.content)
            return
        }

        do {
            guard
                let pipi = content.userInfo["pipi"] as? [String: Any],
                let hostId = pipi["hostId"] as? String,
                let envelope = pipi["ciphertext"] as? String,
                let deviceKey = try sharedDeviceKey(hostId: hostId)
            else {
                deliverFallback(content, handler: contentHandler)
                return
            }

            let plaintext = try openEnvelope(envelope, deviceKey: deviceKey)
            guard
                let object = try JSONSerialization.jsonObject(with: plaintext) as? [String: Any],
                (object["v"] as? Int) == 1,
                (object["hostId"] as? String) == hostId
            else {
                deliverFallback(content, handler: contentHandler)
                return
            }

            let rawKind = object["kind"] as? String ?? "message"
            let kind = rawKind == "blocked" ? "approval" : rawKind == "done" ? "finished" : rawKind
            let sessionTitle = (object["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let hostName = (object["hostName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            content.title = !sessionTitle.isEmpty ? sessionTitle : (!hostName.isEmpty ? hostName : "pipi")
            if !hostName.isEmpty && hostName != content.title { content.subtitle = hostName }
            content.body = localizedBody(kind: kind)
            if let sessionId = object["sessionId"] as? String, !sessionId.isEmpty { content.threadIdentifier = sessionId }
            content.userInfo["pipiDecrypted"] = [
                "kind": kind,
                "hostId": hostId,
                "sessionId": object["sessionId"] as? String ?? "",
                "at": object["at"] as? Double ?? Date().timeIntervalSince1970 * 1000,
            ]
            contentHandler(content)
        } catch {
            // Even a decryption/keychain failure is localized; the relay payload
            // itself carries no user language and stays implementation-neutral.
            deliverFallback(content, handler: contentHandler)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let bestAttemptContent {
            contentHandler(bestAttemptContent)
        }
    }

    private func deliverFallback(_ content: UNMutableNotificationContent, handler: (UNNotificationContent) -> Void) {
        content.title = "pipi"
        content.body = localizedBody(kind: "fallback")
        handler(content)
    }

    private func languageCode() -> String {
        let preferred = (Locale.preferredLanguages.first ?? "en").lowercased()
        if preferred.hasPrefix("zh") {
            return preferred.contains("hant") || preferred.contains("tw") || preferred.contains("hk") || preferred.contains("mo") ? "zh-Hant" : "zh"
        }
        return String(preferred.prefix(2))
    }

    private func localizedBody(kind: String) -> String {
        let lang = languageCode()
        switch (kind, lang) {
        case ("approval", "zh"): return "需要你的确认"
        case ("approval", "zh-Hant"): return "需要你的確認"
        case ("approval", "ja"): return "確認が必要です"
        case ("approval", "ko"): return "확인이 필요합니다"
        case ("approval", "fr"): return "Confirmation requise"
        case ("approval", "de"): return "Bestätigung erforderlich"
        case ("approval", "es"): return "Necesita tu aprobación"
        case ("approval", _): return "Needs your approval"

        case ("failed", "zh"): return "运行失败"
        case ("failed", "zh-Hant"): return "執行失敗"
        case ("failed", "ja"): return "実行に失敗しました"
        case ("failed", "ko"): return "실행에 실패했습니다"
        case ("failed", "fr"): return "Échec de l’exécution"
        case ("failed", "de"): return "Ausführung fehlgeschlagen"
        case ("failed", "es"): return "Error de ejecución"
        case ("failed", _): return "Run failed"

        case ("finished", "zh"): return "回复已完成"
        case ("finished", "zh-Hant"): return "回覆已完成"
        case ("finished", "ja"): return "返信が届きました"
        case ("finished", "ko"): return "답장이 도착했습니다"
        case ("finished", "fr"): return "Réponse disponible"
        case ("finished", "de"): return "Antwort bereit"
        case ("finished", "es"): return "Respuesta lista"
        case ("finished", _): return "Reply ready"

        case ("fallback", "zh"): return "你有新动态"
        case ("fallback", "zh-Hant"): return "你有新動態"
        case ("fallback", "ja"): return "新しい更新があります"
        case ("fallback", "ko"): return "새 업데이트가 있습니다"
        case ("fallback", "fr"): return "Vous avez une nouvelle mise à jour"
        case ("fallback", "de"): return "Du hast ein neues Update"
        case ("fallback", "es"): return "Tienes una novedad"
        case ("fallback", _): return "You have a new update"

        case (_, "zh"): return "有新动态"
        case (_, "zh-Hant"): return "有新動態"
        case (_, "ja"): return "新しい更新があります"
        case (_, "ko"): return "새 업데이트가 있습니다"
        case (_, "fr"): return "Nouvelle mise à jour"
        case (_, "de"): return "Neues Update"
        case (_, "es"): return "Nueva actualización"
        default: return "New update"
        }
    }

    private func openEnvelope(_ envelope: String, deviceKey: Data) throws -> Data {
        guard var packed = Data(base64URLEncoded: envelope), packed.count > 1 + 12 + 16, packed[0] == 1 else {
            throw PushCryptoError.badEnvelope
        }
        packed.removeFirst()
        let nonceData = packed.prefix(12)
        let combined = packed.dropFirst(12)
        let key = try derivePushKey(deviceKey: deviceKey)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: combined.dropLast(16), tag: combined.suffix(16))
        return try AES.GCM.open(box, using: key, authenticating: aad)
    }

    private func derivePushKey(deviceKey: Data) throws -> SymmetricKey {
        guard deviceKey.count == 32 else { throw PushCryptoError.badDeviceKey }
        let salt = Data(SHA256.hash(data: hkdfSaltInput))
        return HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: deviceKey),
            salt: salt,
            info: hkdfInfo,
            outputByteCount: 32
        )
    }

    private func encodeURIComponent(_ raw: String) -> String {
        let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        return raw.utf8.map { byte -> String in
            let scalar = UnicodeScalar(byte)
            if unreserved.contains(scalar) { return String(scalar) }
            return String(format: "%%%02X", byte)
        }.joined()
    }

    private func sharedDeviceKey(hostId: String) throws -> Data? {
        let account = "pipi.host.\(encodeURIComponent(hostId)).device-key"
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: appGroup,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let raw = item as? Data, let text = String(data: raw, encoding: .utf8), let key = Data(base64URLEncoded: text) else {
            throw PushCryptoError.keychain(status)
        }
        return key
    }
}

private enum PushCryptoError: Error {
    case badEnvelope
    case badDeviceKey
    case keychain(OSStatus)
}

private extension Data {
    init?(base64URLEncoded string: String) {
        var value = string.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let remainder = value.count % 4
        if remainder != 0 { value += String(repeating: "=", count: 4 - remainder) }
        self.init(base64Encoded: value)
    }
}
