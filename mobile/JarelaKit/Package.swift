// swift-tools-version: 6.0
import PackageDescription

// JarelaKit: everything the iOS client needs that is not UI. No third-party
// dependencies. Builds and tests on macOS (`swift test`) so the logic can be
// verified without a simulator.
let package = Package(
    name: "JarelaKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "JarelaKit", targets: ["JarelaKit"]),
    ],
    targets: [
        .target(name: "JarelaKit"),
        .testTarget(
            name: "JarelaKitTests",
            dependencies: ["JarelaKit"],
            resources: [.copy("Fixtures")]
        ),
    ]
)
