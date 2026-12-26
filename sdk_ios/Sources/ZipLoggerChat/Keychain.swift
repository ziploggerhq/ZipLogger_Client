#if canImport(UIKit)
import Foundation
import Security
import ZipLoggerChatCore

/// One item of the Keychain: readable after the first unlock, only on this device, and in no backup.
@MainActor final class KeychainKeeper: Keeper {
    private let account: String
    init(account: String) { self.account = account }

    private var item: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.ziplogger.chat", kSecAttrAccount: account]
    }

    func load() -> Loaded {
        var query = item
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var found: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &found) {
        case errSecSuccess: return (found as? Data).map(Loaded.data) ?? .nothing
        case errSecInteractionNotAllowed: return .locked
        // Not there, or a Keychain that does not work: a new secret is made, and saving it says so when it fails.
        default: return .nothing
        }
    }

    func save(_ data: Data) -> Bool {
        let values: [CFString: Any] = [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        let updated = SecItemUpdate(item as CFDictionary, values as CFDictionary)
        guard updated == errSecItemNotFound else { return updated == errSecSuccess }
        return SecItemAdd(item.merging(values) { _, new in new } as CFDictionary, nil) == errSecSuccess
    }

    func erase() { SecItemDelete(item as CFDictionary) }
}
#endif
