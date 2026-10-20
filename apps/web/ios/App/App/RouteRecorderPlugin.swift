import Foundation
import UIKit
import CoreLocation
import Capacitor

/**
 Records an activity's route natively. iOS pauses the app's web view (the game's JavaScript) when
 the screen is locked or the app is in the background, but keeps native code running while the app
 has background location. So the route is kept here, and the game reads it in batches whenever it's
 awake (`read`), instead of one message per GPS reading.

 The route and the recorder's counters are also written to a file, so they survive the web view
 being reloaded or the app being closed: on the next launch `status` reports the unfinished route
 and the game picks it up.

 JavaScript (apps/web/src/native.js):
   RouteRecorder.start({ sessionId, resume })  → { recording }   asks for location permission if needed
   RouteRecorder.read({ from })                → { points: [{ lat, lng, acc, spd, t, bg }], next, total, recording, sessionId, stats }
   RouteRecorder.stop()                        → { total, stats }
   RouteRecorder.status()                      → { recording, sessionId, total, startedAt, stats, authorization }
   RouteRecorder.clear()
   RouteRecorder.openSettings()
 Errors: code "NOT_AUTHORIZED" when location is off for the app.
 */
@objc(RouteRecorderPlugin)
public class RouteRecorderPlugin: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {
    public let identifier = "RouteRecorderPlugin"
    public let jsName = "RouteRecorder"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise)
    ]

    private static let maxPerRead = 5000
    private static let saveEvery = 20

    // All state is used on the main thread only (CLLocationManager's delegate runs there too)
    private var manager: CLLocationManager?
    private var points: [[String: Any]] = []
    private var sessionId: String?
    private var recording = false
    private var startedAt: Double = 0
    private var stats: [String: Any] = RouteRecorderPlugin.emptyStats()
    private var unsaved = 0
    private var pendingStart: CAPPluginCall?

    private static func emptyStats() -> [String: Any] {
        return [
            "fixes": 0, "backgroundFixes": 0, "backgrounds": 0, "foregrounds": 0,
            "memoryWarnings": 0, "errors": 0, "lastError": "", "lastFixAt": 0, "restoredFromFile": false
        ]
    }

    // The session ID for JavaScript or JSON: null when there's none
    private var nullableSessionId: Any {
        if let id = sessionId { return id }
        return NSNull()
    }

    private var fileURL: URL {
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appendingPathComponent("route-recording.json")
    }

    // MARK: - Lifecycle

    public override func load() {
        DispatchQueue.main.async {
            self.restore()
            let center = NotificationCenter.default
            center.addObserver(self, selector: #selector(self.didEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
            center.addObserver(self, selector: #selector(self.willEnterForeground), name: UIApplication.willEnterForegroundNotification, object: nil)
            center.addObserver(self, selector: #selector(self.memoryWarning), name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
            center.addObserver(self, selector: #selector(self.willTerminate), name: UIApplication.willTerminateNotification, object: nil)
        }
    }

    @objc private func didEnterBackground() {
        bump("backgrounds")
        save()
    }

    @objc private func willEnterForeground() {
        bump("foregrounds")
    }

    @objc private func memoryWarning() {
        bump("memoryWarnings")
        save()
    }

    @objc private func willTerminate() {
        save()
    }

    private func bump(_ key: String) {
        stats[key] = ((stats[key] as? Int) ?? 0) + 1
    }

    // MARK: - JavaScript API

    @objc func start(_ call: CAPPluginCall) {
        let id = call.getString("sessionId")
        let resume = call.getBool("resume") ?? false
        DispatchQueue.main.async {
            if !(resume && id != nil && id == self.sessionId) {
                self.points = []
                self.stats = RouteRecorderPlugin.emptyStats()
                self.startedAt = Date().timeIntervalSince1970 * 1000
            }
            self.sessionId = id
            let manager = self.manager ?? CLLocationManager()
            self.manager = manager
            manager.delegate = self
            manager.activityType = .fitness
            manager.desiredAccuracy = kCLLocationAccuracyBest
            manager.distanceFilter = kCLDistanceFilterNone
            manager.pausesLocationUpdatesAutomatically = false
            manager.allowsBackgroundLocationUpdates = true
            manager.showsBackgroundLocationIndicator = true

            switch manager.authorizationStatus {
            case .notDetermined:
                // Answered in locationManagerDidChangeAuthorization
                self.pendingStart = call
                manager.requestWhenInUseAuthorization()
            case .denied, .restricted:
                call.reject("Location is off for QuestConquer", "NOT_AUTHORIZED")
            default:
                self.beginUpdates()
                call.resolve(["recording": true])
            }
        }
    }

    @objc func read(_ call: CAPPluginCall) {
        let from = max(0, call.getInt("from") ?? 0)
        DispatchQueue.main.async {
            let end = min(self.points.count, from + RouteRecorderPlugin.maxPerRead)
            let slice = from < end ? Array(self.points[from..<end]) : []
            call.resolve([
                "points": slice,
                "next": end,
                "total": self.points.count,
                "recording": self.recording,
                "sessionId": self.nullableSessionId,
                "stats": self.stats
            ])
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.manager?.stopUpdatingLocation()
            self.recording = false
            self.save()
            call.resolve(["total": self.points.count, "stats": self.stats])
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve([
                "recording": self.recording,
                "sessionId": self.nullableSessionId,
                "total": self.points.count,
                "startedAt": self.startedAt,
                "stats": self.stats,
                "authorization": self.authorizationName()
            ])
        }
    }

    @objc func clear(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.manager?.stopUpdatingLocation()
            self.recording = false
            self.points = []
            self.sessionId = nil
            self.stats = RouteRecorderPlugin.emptyStats()
            try? FileManager.default.removeItem(at: self.fileURL)
            call.resolve()
        }
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString) else {
                return call.reject("No link to Settings")
            }
            UIApplication.shared.open(url) { opened in
                opened ? call.resolve() : call.reject("Could not open Settings")
            }
        }
    }

    // MARK: - Location

    private func beginUpdates() {
        manager?.startUpdatingLocation()
        recording = true
        save()
    }

    public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard let call = pendingStart else { return }
        switch manager.authorizationStatus {
        case .notDetermined:
            return   // still asking
        case .denied, .restricted:
            pendingStart = nil
            call.reject("Location is off for QuestConquer", "NOT_AUTHORIZED")
        default:
            pendingStart = nil
            beginUpdates()
            call.resolve(["recording": true])
        }
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard recording else { return }
        let background = UIApplication.shared.applicationState == .background
        for location in locations {
            let time = location.timestamp.timeIntervalSince1970 * 1000
            // Ignore a cached fix from before this activity started
            if time < startedAt - 5000 { continue }
            points.append([
                "lat": location.coordinate.latitude,
                "lng": location.coordinate.longitude,
                "acc": location.horizontalAccuracy,
                "spd": location.speed,
                "t": time,
                "bg": background
            ])
            bump("fixes")
            if background { bump("backgroundFixes") }
            stats["lastFixAt"] = time
            unsaved += 1
        }
        if unsaved >= RouteRecorderPlugin.saveEvery { save() }
    }

    public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if let clError = error as? CLError, clError.code == .locationUnknown {
            return   // no fix yet; iOS keeps trying
        }
        bump("errors")
        stats["lastError"] = error.localizedDescription
    }

    private func authorizationName() -> String {
        switch manager?.authorizationStatus ?? CLLocationManager().authorizationStatus {
        case .authorizedAlways: return "always"
        case .authorizedWhenInUse: return "whenInUse"
        case .denied: return "denied"
        case .restricted: return "restricted"
        default: return "notDetermined"
        }
    }

    // MARK: - The file copy

    private func save() {
        unsaved = 0
        guard sessionId != nil || !points.isEmpty else { return }
        let record: [String: Any] = [
            "sessionId": nullableSessionId,
            "recording": recording,
            "startedAt": startedAt,
            "stats": stats,
            "points": points
        ]
        if let data = try? JSONSerialization.data(withJSONObject: record) {
            try? data.write(to: fileURL, options: .atomic)
        }
    }

    // After a relaunch: the route from before, not recording any more (location stopped with the app)
    private func restore() {
        guard let data = try? Data(contentsOf: fileURL),
              let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        sessionId = record["sessionId"] as? String
        startedAt = (record["startedAt"] as? Double) ?? 0
        points = (record["points"] as? [[String: Any]]) ?? []
        stats = (record["stats"] as? [String: Any]) ?? RouteRecorderPlugin.emptyStats()
        stats["restoredFromFile"] = true
        recording = false
    }
}
