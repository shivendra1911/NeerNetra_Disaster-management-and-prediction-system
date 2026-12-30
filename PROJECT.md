# Project: NeerNetra 24/7 Background BLE Mesh & Lockscreen Telecom Wake-Up

## Architecture
- **Mobile Application**: React Native 0.86.3 / Expo 57.0.21 hybrid app with dedicated native Android subsystem in `mobile/android/app/src/main/java/com/neernetra/disaster`.
- **Target OS / SDK**: `compileSdkVersion 35`, `targetSdkVersion 35`, `minSdkVersion 24`. Verified on dual Motorola Android 16 (API 36) test hardware.
- **Subsystem Boundaries & Data Flow**:
  1. **24/7 BLE Mesh Foreground Service (`NeerNetraMeshService`)**:
     - Manages Android `PARTIAL_WAKE_LOCK` and Wi-Fi lock.
     - Hosts `NeerNetraNativeMeshManager` which runs `BluetoothLeScanner` and `BluetoothLeAdvertiser`.
     - Ingests incoming BLE packets (type 7 / `CALL_REQ` / `GROUP_CALL`).
     - Drives continuous incoming call ringtone playback, emergency audio focus, and posts full-screen call notifications.
  2. **Android Telecom ConnectionService (`NeerNetraConnectionService`)**:
     - Registers self-managed `PhoneAccount` ("NeerNetra Disaster Intercom").
     - Handles `addNewIncomingCall` -> `onCreateIncomingConnection` -> launches `IncomingCallActivity` with background activity start options and coordinates call lifecycle (answer/reject/disconnect).
  3. **Lockscreen Call Presentation Activity (`IncomingCallActivity`)**:
     - Configured with `showWhenLocked`, `turnScreenOn`, and window flags (`FLAG_SHOW_WHEN_LOCKED | FLAG_TURN_SCREEN_ON | FLAG_KEEP_SCREEN_ON`).
     - Requests audio focus, manages active call screen, and dismisses keyguard on answer.
  4. **Watchdog Service (`NeerNetraWatchdogService`)**:
     - Secondary foreground service in `:watchdog` process ensuring main mesh service health with proper Android 14+ `FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE`.
  5. **Multi-Device ADB Test Environment**:
     - Device 1: Motorola moto g85 5G (`ZA222N94BP`)
     - Device 2: Motorola moto g35 5G (`ZA2238ZWKZ`)

## Feature Inventory
| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| 1 | Screen-Off Scan Filter Fix | Remove empty wildcard ScanFilter and enforce explicit UUID & manufacturer filters to prevent AOSP ScanManager silencing on screen lock | M1 | Survey (Explorer 1 & 3) |
| 2 | Primary PDU NodeId Embedding | Embed node identifier in primary BLE advertisement packet so passive screen-off scanners receive valid canonicalId without needing scan response | M1 | Survey (Explorer 1) |
| 3 | Stabilize Advertising & Scanning Lifecycle | Remove 25s restart cycle (`refreshAdvertising()` & scan stop/start) that causes BLE flapping and triggers 5-scans/30s throttling | M1 | Survey (Explorer 1) |
| 4 | Dead Central Watchdog Eviction | Evict disconnected Centrals from `connectedCentrals` after 3 consecutive watchdog timeouts to stop 60ms looper flood | M1 | Survey (Explorer 1) |
| 5 | Android 14+ FGS Crash Prevention | Update `NeerNetraMeshService.onStartCommand()` and `NeerNetraWatchdogService` to always specify `FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE` in `startForeground` | M1 | Survey (Explorer 1 & 3) |
| 6 | Permission & Manifest Optimization | Remove `neverForLocation` from `BLUETOOTH_SCAN` in `AndroidManifest.xml` and sync package in `app.json` to `com.neernetra.disaster` | M1 | Survey (Explorer 1 & 3) |
| 7 | Service-Level Ringtone & Audio Focus | Add dedicated ringtone player (`MediaPlayer` + `RingtoneManager` fallback) with audio focus in `NeerNetraMeshService` when `isVoiceCall == true` | M1 | Survey (Explorer 2) |
| 8 | Dedicated Call Notification Channel | Create `neernetra_call_channel_v4` with `IMPORTANCE_HIGH`/`MAX`, `USAGE_NOTIFICATION_RINGTONE`, DND bypass, and public lockscreen visibility | M1 | Survey (Explorer 2) |
| 9 | Full-Screen Notification & BAL Flags | Configure `NotificationCompat.CallStyle` / `setFullScreenIntent` with `MODE_BACKGROUND_ACTIVITY_START_ALLOWED` and grant `USE_FULL_SCREEN_INTENT` / `SYSTEM_ALERT_WINDOW` | M1 | Survey (Explorer 2 & 3) |
| 10 | Lockscreen Window & Wake Flags | Add legacy window flags, dedicated `PARTIAL_WAKE_LOCK`, and keyguard dismissal in `IncomingCallActivity` | M1 | Survey (Explorer 2) |
| 11 | Multi-Device ADB Deployment & E2E Verification | Assemble APK, install on both Motorola devices (`ZA222N94BP` & `ZA2238ZWKZ`), grant permissions, and verify 24/7 background peer discovery and lockscreen incoming call wake-up | M1 | Survey (Explorer 3) |

## Milestones
| # | Name | Scope | Dependencies | Status |
|---|------|-------|-------------|--------|
| 1 | Comprehensive 24/7 Background BLE Mesh, Lockscreen Telecom Wake-Up & Dual-Device Verification | Fix all 10 root causes in native Android codebase, assemble APK, deploy to Moto g85 and Moto g35, and verify 100% E2E calling with locked/sleeping screens | none | IN_PROGRESS |

## Interface Contracts
### MeshPacket Ingress ↔ Notification & Telecom Wake-up
- Source: `NeerNetraNativeMeshManager.checkAndTriggerWhatsAppCallOrAlert(byte[] packet)`
- Target: `NeerNetraMeshService.wakeScreenAndShowNotification(Context, String title, String message, String emergencyType, byte[] payload)`
- Handling:
  - If `emergencyType.equals("CALL_REQ") || emergencyType.equals("GROUP_CALL")`:
    - `isVoiceCall = true`
    - Start service-level ringing (`playIncomingCallRingtone(context)`)
    - Delegate to Telecom `NeerNetraConnectionService.triggerIncomingCall(...)`
    - Post notification to `neernetra_call_channel_v4` with `setFullScreenIntent(pendingIntent, true)`, `setOngoing(true)`, and `CATEGORY_CALL`
    - Acquire `SCREEN_BRIGHT_WAKE_LOCK` for screen wake

### Telecom Connection ↔ IncomingCallActivity
- In `NeerNetraConnectionService.onCreateIncomingConnection`:
  - `connection.setRinging()`
  - Launch `IncomingCallActivity` with `FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_CLEAR_TOP` and `ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED`
- In `IncomingCallActivity`:
  - `setShowWhenLocked(true)`, `setTurnScreenOn(true)`
  - `getWindow().addFlags(FLAG_SHOW_WHEN_LOCKED | FLAG_TURN_SCREEN_ON | FLAG_KEEP_SCREEN_ON | FLAG_ALLOW_LOCK_WHILE_SCREEN_ON)`
  - Hold `PARTIAL_WAKE_LOCK` for 45s during ringing
  - Stop ringing via broadcast to `NeerNetraMeshService` on answer or decline

## Code Layout
- `mobile/android/app/src/main/AndroidManifest.xml` (Permissions, service declarations, flags)
- `mobile/android/app/src/main/java/com/neernetra/disaster/NeerNetraMeshService.java` (FGS lifecycle, ringtone player, notification channel, full-screen intent)
- `mobile/android/app/src/main/java/com/neernetra/disaster/NeerNetraNativeMeshManager.java` (BLE scan filters, advertising packet structure, scan recycling, dead central eviction)
- `mobile/android/app/src/main/java/com/neernetra/disaster/NeerNetraWatchdogService.java` (Watchdog FGS type)
- `mobile/android/app/src/main/java/com/neernetra/disaster/NeerNetraConnectionService.java` (Self-managed call handling, background activity launch)
- `mobile/android/app/src/main/java/com/neernetra/disaster/IncomingCallActivity.java` (Lockscreen window flags, audio focus, wake lock)
- `mobile/app.json` (Package identifier sync)
