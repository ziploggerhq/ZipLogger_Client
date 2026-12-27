// swift-tools-version:5.9
// The chat for iOS apps. Swift Package Manager reads the manifest from the top of a repository; everything else of it is in sdk_ios/.
import PackageDescription

let package = Package(
    name: "ZipLoggerChat",
    // macOS only so that `swift test` runs on a Mac: the window exists on iOS alone.
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [.library(name: "ZipLoggerChat", targets: ["ZipLoggerChat"])],
    targets: [
        // Everything that needs no screen: Foundation only, tested on Linux too.
        .target(name: "ZipLoggerChatCore", path: "sdk_ios/Sources/ZipLoggerChatCore"),
        .target(name: "ZipLoggerChat", dependencies: ["ZipLoggerChatCore"], path: "sdk_ios/Sources/ZipLoggerChat", resources: [.process("Resources")]),
        .testTarget(name: "ZipLoggerChatCoreTests", dependencies: ["ZipLoggerChatCore"], path: "sdk_ios/Tests/ZipLoggerChatCoreTests"),
    ],
    swiftLanguageVersions: [.v5]
)
