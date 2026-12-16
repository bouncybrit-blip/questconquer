import Foundation
import UIKit
import AuthenticationServices
import CryptoKit
import Capacitor

/**
 Passkeys for the private details vault, in the iPhone app. In a browser the game uses WebAuthn's
 PRF extension (identity vault-passkey.js); the app's page isn't on the game's website address, so
 it asks iOS directly, for a passkey on the launch domain (patchquest.site). The app's Associated
 Domains entitlement (webcredentials:patchquest.site) and the site's apple-app-site-association file
 let it. They're the same passkeys as on the website, shared through the player's iCloud Keychain.

 The PRF secret (iOS 18 and later) comes from the passkey, on this phone, after Face ID, Touch ID or
 the passcode. It unlocks the vault here and is never stored or sent. The challenge is random and
 never checked: this proves nothing to the server. iOS does the cryptography; CryptoKit is only used
 to read the secret's bytes.

 JavaScript (apps/web/src/native-passkeys.js, which makes this look like navigator.credentials):
   VaultPasskey.support()  → { prf }   true on iOS 18 and later
   VaultPasskey.create({ rpId, userId, name, challenge, exclude: [id], salt })
                           → { id, prfSupported, prf }   prf: the secret for salt, or null if iOS gives it on first use
   VaultPasskey.get({ rpId, challenge, allow: [{ id, salt }] })
                           → { id, prf }
 IDs, salts, challenges and secrets are base64url. Errors: code "CANCELLED" (closed or timed out),
 "EXISTS" (this passkey is already there), "UNSUPPORTED" (before iOS 18), "FAILED".
 */
@objc(VaultPasskeyPlugin)
public class VaultPasskeyPlugin: CAPPlugin, CAPBridgedPlugin, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    public let identifier = "VaultPasskeyPlugin"
    public let jsName = "VaultPasskey"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "support", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "create", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise)
    ]

    // One prompt at a time; kept here so the controller lives until iOS answers (main thread only)
    private var pending: CAPPluginCall?
    private var controller: ASAuthorizationController?

    @objc func support(_ call: CAPPluginCall) {
        if #available(iOS 18.0, *) {
            call.resolve(["prf": true])
        } else {
            call.resolve(["prf": false])
        }
    }

    @objc func create(_ call: CAPPluginCall) {
        guard #available(iOS 18.0, *) else { return unsupported(call) }
        guard let rpId = call.getString("rpId"), !rpId.isEmpty,
              let name = call.getString("name"),
              let userId = VaultPasskeyPlugin.data(call.getString("userId")),
              let challenge = VaultPasskeyPlugin.data(call.getString("challenge")),
              let salt = VaultPasskeyPlugin.data(call.getString("salt")) else {
            return call.reject("Missing rpId, name, userId, challenge or salt", "FAILED")
        }
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: rpId)
        let request = provider.createCredentialRegistrationRequest(challenge: challenge, name: name, userID: userId)
        request.userVerificationPreference = .required
        request.prf = .inputValues(.init(saltInput1: salt))
        let exclude = (call.getArray("exclude", String.self) ?? []).compactMap { VaultPasskeyPlugin.data($0) }
        request.excludedCredentials = exclude.map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) }
        perform(request, for: call)
    }

    @objc func get(_ call: CAPPluginCall) {
        guard #available(iOS 18.0, *) else { return unsupported(call) }
        guard let rpId = call.getString("rpId"), !rpId.isEmpty,
              let challenge = VaultPasskeyPlugin.data(call.getString("challenge")) else {
            return call.reject("Missing rpId or challenge", "FAILED")
        }
        var salts: [Data: ASAuthorizationPublicKeyCredentialPRFAssertionInput.InputValues] = [:]
        var allowed: [ASAuthorizationPlatformPublicKeyCredentialDescriptor] = []
        for item in call.getArray("allow", JSObject.self) ?? [] {
            guard let id = VaultPasskeyPlugin.data(item["id"] as? String),
                  let salt = VaultPasskeyPlugin.data(item["salt"] as? String) else { continue }
            salts[id] = .init(saltInput1: salt)
            allowed.append(ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: id))
        }
        if allowed.isEmpty { return call.reject("No passkeys to ask for", "FAILED") }
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: rpId)
        let request = provider.createCredentialAssertionRequest(challenge: challenge)
        request.userVerificationPreference = .required
        request.allowedCredentials = allowed
        request.prf = .perCredentialInputValues(salts)
        perform(request, for: call)
    }

    private func unsupported(_ call: CAPPluginCall) {
        call.reject("Passkeys for private details need iOS 18 or later", "UNSUPPORTED")
    }

    private func perform(_ request: ASAuthorizationRequest, for call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let earlier = self.pending {
                earlier.reject("Another passkey prompt replaced this one", "CANCELLED")
            }
            self.pending = call
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            self.controller = controller
            controller.performRequests()
        }
    }

    private func finish() -> CAPPluginCall? {
        let call = pending
        pending = nil
        controller = nil
        return call
    }

    // --- ASAuthorizationController ---

    public func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        return bridge?.viewController?.view.window ?? ASPresentationAnchor()
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        guard let call = finish() else { return }
        guard #available(iOS 18.0, *) else { return unsupported(call) }
        if let made = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration {
            var secret: JSValue = NSNull()
            if let first = made.prf?.first { secret = VaultPasskeyPlugin.base64url(VaultPasskeyPlugin.bytes(first)) }
            call.resolve([
                "id": VaultPasskeyPlugin.base64url(made.credentialID),
                "prfSupported": made.prf?.isSupported ?? false,
                "prf": secret
            ])
        } else if let used = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion {
            var secret: JSValue = NSNull()
            if let prf = used.prf { secret = VaultPasskeyPlugin.base64url(VaultPasskeyPlugin.bytes(prf.first)) }
            call.resolve([
                "id": VaultPasskeyPlugin.base64url(used.credentialID),
                "prf": secret
            ])
        } else {
            call.reject("iOS gave an unexpected kind of credential", "FAILED")
        }
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        guard let call = finish() else { return }
        let code = (error as? ASAuthorizationError)?.code
        if code == .canceled {
            return call.reject("The passkey prompt was closed or timed out", "CANCELLED")
        }
        if #available(iOS 18.0, *), code == .matchedExcludedCredential {
            return call.reject("This device already has a passkey for your private details", "EXISTS")
        }
        call.reject(error.localizedDescription, "FAILED")
    }

    // --- base64url, as the web side uses ---

    private static func data(_ text: String?) -> Data? {
        guard var s = text, !s.isEmpty else { return nil }
        s = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while s.count % 4 != 0 { s += "=" }
        return Data(base64Encoded: s)
    }

    private static func base64url(_ data: Data) -> String {
        return data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func bytes(_ key: SymmetricKey) -> Data {
        return key.withUnsafeBytes { Data($0) }
    }
}
