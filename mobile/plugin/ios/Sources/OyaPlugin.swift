// Notifications on iPhone: permission, Apple's device token, and the lane a tapped
// notification was about. Tauri's app delegate does not pass the device token on, so the
// two delegate methods are added to whatever class is the app's delegate at load.
import ObjectiveC
import Tauri
import UIKit
import UserNotifications
import WebKit

/// The token or the failure, waited on by `register`.
private var waiting: [Invoke] = []

class OyaPlugin: Plugin, UNUserNotificationCenterDelegate {
  static var shared: OyaPlugin?

  override init() {
    super.init()
    OyaPlugin.shared = self
    UNUserNotificationCenter.current().delegate = self
    addTokenMethods()
  }

  /// Ask to notify, register with Apple, and answer with the token: `{platform, token, sandbox}`.
  @objc public func register(_ invoke: Invoke) {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
      guard granted else {
        invoke.reject("Notifications are off.")
        return
      }
      DispatchQueue.main.async {
        waiting.append(invoke)
        UIApplication.shared.registerForRemoteNotifications()
      }
    }
  }

  /// Take away every notification about one lane: it was answered, or opened.
  @objc public func clear(_ invoke: Invoke) {
    struct Args: Decodable { let lane: String }
    guard let args = try? invoke.parseArgs(Args.self) else {
      invoke.reject("No lane.")
      return
    }
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { delivered in
      let ids = delivered.filter { ($0.request.content.userInfo["lane"] as? String) == args.lane }
        .map { $0.request.identifier }
      center.removeDeliveredNotifications(withIdentifiers: ids)
      invoke.resolve()
    }
  }

  static func gotToken(_ token: Data) {
    let hex = token.map { String(format: "%02x", $0) }.joined()
    #if DEBUG
      let sandbox = true
    #else
      let sandbox = false
    #endif
    for invoke in waiting { invoke.resolve(["platform": "ios", "token": hex, "sandbox": sandbox]) }
    waiting.removeAll()
  }

  static func noToken(_ error: Error) {
    for invoke in waiting { invoke.reject(error.localizedDescription) }
    waiting.removeAll()
  }

  /// Shown while the app is open as well, so a waiting card is not missed on another screen.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .sound])
  }

  /// A tap: the page opens that lane.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let info = response.notification.request.content.userInfo
    if let project = info["project"] as? String, let lane = info["lane"] as? String {
      trigger("opened", data: ["project": project, "lane": lane])
    }
    completionHandler()
  }

  /// Give the app delegate the two methods Apple calls with the device token.
  private func addTokenMethods() {
    guard let delegate = UIApplication.shared.delegate else { return }
    let type: AnyClass = object_getClass(delegate)!
    let got: @convention(block) (AnyObject, UIApplication, Data) -> Void = { _, _, token in OyaPlugin.gotToken(token) }
    let failed: @convention(block) (AnyObject, UIApplication, Error) -> Void = { _, _, error in OyaPlugin.noToken(error) }
    class_addMethod(
      type, #selector(UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:)),
      imp_implementationWithBlock(got), "v@:@@")
    class_addMethod(
      type, #selector(UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:)),
      imp_implementationWithBlock(failed), "v@:@@")
  }
}

@_cdecl("init_plugin_oya")
public func initPlugin() -> Plugin {
  return OyaPlugin()
}
