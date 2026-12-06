import Foundation
import Security

/// Reference Shared App Group Keychain bridge for the nsh iOS runtime.
///
/// Store only host-scoped E2EE device keys and cloud tokens here; ordinary
/// preferences stay in UserDefaults. The account strings are the exact names
/// used by `remote/keychain.ts`, so the TypeScript layer and the notification
/// service extension read one secret.
public enum PipiKeychainBridge {
    public static var accessGroup = "group.dev.pipi.app"
    public static var service = "app.pipi.push"

    public static func hostKeyAccount(hostId: String) -> String {
        "pipi.host.\(escape(hostId)).device-key"
    }

    public static func cloudTokenAccount(url: String) -> String {
        "pipi.cloud.\(escape(url)).token"
    }

    public static func set(_ value: String, account: String) throws {
        guard let data = value.data(using: .utf8) else { throw KeychainBridgeError.badValue }
        let query = baseQuery(account: account)
        let attributes = [kSecValueData as String: data]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        if status != errSecItemNotFound { throw KeychainBridgeError.keychain(status) }
        var insert = query
        insert[kSecValueData as String] = data
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let insertStatus = SecItemAdd(insert as CFDictionary, nil)
        guard insertStatus == errSecSuccess else { throw KeychainBridgeError.keychain(insertStatus) }
    }

    public static func get(account: String) throws -> String? {
        var query = baseQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainBridgeError.keychain(status) }
        guard let data = item as? Data, let value = String(data: data, encoding: .utf8) else { throw KeychainBridgeError.badValue }
        return value
    }

    public static func delete(account: String) throws {
        let status = SecItemDelete(baseQuery(account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainBridgeError.keychain(status) }
    }

    private static func baseQuery(account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup,
        ]
    }

    private static func escape(_ raw: String) -> String {
        // JavaScript encodeURIComponent: unreserved ASCII plus percent-encoded UTF-8.
        let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        return raw.utf8.map { byte -> String in
            let scalar = UnicodeScalar(byte)
            if unreserved.contains(scalar) { return String(scalar) }
            return String(format: "%%%02X", byte)
        }.joined()
    }
}

public enum KeychainBridgeError: Error {
    case badValue
    case keychain(OSStatus)
}
