import UIKit
import Capacitor

/// The app's Capacitor screen, with the app's own native plugins registered (RouteRecorderPlugin.swift)
class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(RouteRecorderPlugin())
    }
}
