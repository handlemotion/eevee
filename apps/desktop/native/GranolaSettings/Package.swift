// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "GranolaSettings",
    platforms: [
        .macOS(.v15)
    ],
    products: [
        .executable(name: "GranolaSettings", targets: ["GranolaSettings"])
    ],
    targets: [
        .executableTarget(
            name: "GranolaSettings",
            path: "Sources/GranolaSettings",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("SwiftUI"),
                .linkedFramework("AVFoundation"),
            ]
        )
    ]
)
