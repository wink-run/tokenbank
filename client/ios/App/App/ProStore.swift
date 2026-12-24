import Capacitor
import StoreKit
import UIKit

final class TokenBankBridge: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(ProStore())
    }
}

@objc(ProStore)
public final class ProStore: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ProStore"
    public let jsName = "ProStore"
    public let pluginMethods: [CAPPluginMethod] = ["products", "buy", "sync", "finish", "manage"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }
    private let ids = ["run.wink.tokenbank.pro.monthly", "run.wink.tokenbank.pro.yearly"]
    private var listener: Task<Void, Never>?

    override public func load() {
        listener = Task { [weak self] in
            for await result in Transaction.updates {
                guard case .verified(let tx) = result, self?.ids.contains(tx.productID) == true else { continue }
                self?.notifyListeners("changed", data: [:])
            }
        }
    }

    deinit { listener?.cancel() }

    @objc func products(_ call: CAPPluginCall) {
        Task {
            do {
                let items = try await Product.products(for: ids)
                call.resolve(["items": items.sorted { $0.price < $1.price }.map {
                    ["id": $0.id, "price": $0.displayPrice]
                }])
            } catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func buy(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                guard let token = UUID(uuidString: call.getString("token") ?? ""),
                      let id = call.getString("id"), ids.contains(id),
                      let product = try await Product.products(for: [id]).first else {
                    call.reject("Product unavailable")
                    return
                }
                switch try await product.purchase(options: [.appAccountToken(token)]) {
                case .success(let result):
                    guard case .verified(let tx) = result else { call.reject("Unverified purchase"); return }
                    call.resolve(["items": [["id": String(tx.id), "signedPayload": result.jwsRepresentation]]])
                case .pending: call.resolve(["pending": true])
                case .userCancelled: call.resolve(["cancelled": true])
                @unknown default: call.reject("Unknown purchase state")
                }
            } catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func sync(_ call: CAPPluginCall) {
        Task {
            do {
                if call.getBool("restore") == true { try await AppStore.sync() }
                var items = [String: [String: String]]()
                for await result in Transaction.unfinished {
                    if case .verified(let tx) = result, ids.contains(tx.productID) {
                        items[String(tx.id)] = ["id": String(tx.id), "signedPayload": result.jwsRepresentation]
                    }
                }
                for await result in Transaction.currentEntitlements {
                    if case .verified(let tx) = result, ids.contains(tx.productID) {
                        items[String(tx.id)] = ["id": String(tx.id), "signedPayload": result.jwsRepresentation]
                    }
                }
                call.resolve(["items": Array(items.values)])
            } catch { call.reject(error.localizedDescription) }
        }
    }

    // Finish only after the cloud ledger has committed the verified transaction.
    @objc func finish(_ call: CAPPluginCall) {
        Task {
            for await result in Transaction.unfinished {
                if case .verified(let tx) = result, ids.contains(tx.productID), String(tx.id) == call.getString("id") {
                    await tx.finish()
                    break
                }
            }
            call.resolve()
        }
    }

    @objc func manage(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let scene = self.bridge?.viewController?.view.window?.windowScene else {
                call.reject("No active window")
                return
            }
            do {
                try await AppStore.showManageSubscriptions(in: scene)
                call.resolve()
            } catch { call.reject(error.localizedDescription) }
        }
    }
}
