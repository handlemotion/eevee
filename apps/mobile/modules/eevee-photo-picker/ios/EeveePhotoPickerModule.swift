import AVFoundation
import ExpoModulesCore
import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers

struct OpenOptions: Record {
  /** Tells this opening's events apart from an earlier one's still loading. */
  @Field var session: Int = 0
  @Field var limit: Int = 6
  /** The library photos already attached, shown ticked (iOS 17 and later). */
  @Field var selected: [String] = []
}

/**
 * The system Photos picker (PHPickerViewController) in a half sheet, as Messages shows it. It runs out of process, so the app needs no
 * photo-library permission and sees only what is picked. On iOS 17 and later each tap reaches the app at once (continuous selection):
 * `onPick` when a photo is ticked, `onRemove` when it is unticked, `onLoad` when its file is ready to upload (or failed). `open`
 * resolves when the sheet goes. Before iOS 17 the picker has its Add button and reports the batch when it closes. `takePhoto` opens the
 * system camera (the one permission the composer asks for).
 */
public final class EeveePhotoPickerModule: Module {
  private var session: PickerSession?
  private var camera: CameraSession?

  public func definition() -> ModuleDefinition {
    Name("EeveePhotoPicker")
    Events("onPick", "onRemove", "onLoad", "onHeight", "onAction")

    Function("close") {
      DispatchQueue.main.async {
        self.session?.dismiss()
      }
    }

    AsyncFunction("open") { (options: OpenOptions, promise: Promise) in
      guard let presenter = self.appContext?.utilities?.currentViewController() else {
        return promise.reject("ERR_PHOTO_PICKER", "There is no screen to show the photo picker on.")
      }
      self.session?.finish()
      let id = options.session
      let session = PickerSession(
        limit: options.limit,
        selected: options.selected,
        send: { [weak self] name, body in
          var body = body
          body["session"] = id
          self?.sendEvent(name, body)
        },
        done: { [weak self] in
          self?.session = nil
          promise.resolve()
        }
      )
      self.session = session
      session.present(from: presenter)
    }
    .runOnQueue(.main)

    /** The system camera, for one photo: resolves it as JPEG ({ uri, mime, name, width, height }), or null when cancelled. */
    AsyncFunction("takePhoto") { (promise: Promise) in
      guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
        return promise.reject("ERR_NO_CAMERA", "This device has no camera.")
      }
      let start: () -> Void = {
        guard let presenter = self.appContext?.utilities?.currentViewController() else {
          return promise.reject("ERR_PHOTO_PICKER", "There is no screen to show the camera on.")
        }
        let camera = CameraSession { [weak self] result in
          self?.camera = nil
          switch result {
          case .success(let photo): promise.resolve(photo as Any?)
          case .failure(let error): promise.reject("ERR_CAMERA", error.localizedDescription)
          }
        }
        self.camera = camera
        camera.present(from: presenter)
      }
      switch AVCaptureDevice.authorizationStatus(for: .video) {
      case .authorized: start()
      case .notDetermined:
        AVCaptureDevice.requestAccess(for: .video) { granted in
          DispatchQueue.main.async {
            if granted { start() } else { promise.reject("ERR_CAMERA_DENIED", "Allow Eevee to use the camera in Settings to take a photo.") }
          }
        }
      default: promise.reject("ERR_CAMERA_DENIED", "Allow Eevee to use the camera in Settings to take a photo.")
      }
    }
    .runOnQueue(.main)
  }
}

/** The system camera (UIImagePickerController); the shot is written upright as JPEG, without its metadata. */
final class CameraSession: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
  private let done: (Result<[String: Any]?, Error>) -> Void

  init(done: @escaping (Result<[String: Any]?, Error>) -> Void) {
    self.done = done
  }

  func present(from presenter: UIViewController) {
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    picker.mediaTypes = [UTType.image.identifier]
    picker.cameraCaptureMode = .photo
    picker.delegate = self
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    presenter.present(picker, animated: true)
  }

  func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
    picker.dismiss(animated: true)
    guard let image = info[.originalImage] as? UIImage else {
      return done(.failure(Uploadable.Failure(errorDescription: "The camera returned no photo.")))
    }
    let done = self.done
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let photo = try Uploadable.jpeg(from: image)
        let name = "Photo.jpg"
        done(.success(["uri": photo.url.absoluteString, "mime": photo.mime, "name": name, "width": photo.width, "height": photo.height]))
      } catch {
        done(.failure(error))
      }
    }
  }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
    picker.dismiss(animated: true)
    done(.success(nil))
  }
}

final class PickerSession: NSObject, PHPickerViewControllerDelegate, UISheetPresentationControllerDelegate {
  private let limit: Int
  private let selected: [String]
  private let send: (String, [String: Any?]) -> Void
  private let done: () -> Void
  private var known: Set<String>
  private var continuous = false
  private var finished = false
  private var trayHeight: CGFloat = 0
  private weak var host: UIViewController?
  private var link: CADisplayLink?
  private var lastTracked: CGFloat = -1
  private var presentedAt = Date.distantFuture

  init(limit: Int, selected: [String], send: @escaping (String, [String: Any?]) -> Void, done: @escaping () -> Void) {
    self.limit = limit
    self.selected = selected
    self.send = send
    self.done = done
    self.known = []
  }

  func present(from presenter: UIViewController) {
    var config = PHPickerConfiguration(photoLibrary: .shared())
    config.filter = .images
    config.selectionLimit = max(1, limit)
    config.preferredAssetRepresentationMode = .current
    if #available(iOS 17, *) {
      continuous = true
      config.selection = .continuous
      config.preselectedAssetIdentifiers = selected
      known = Set(selected)
      // No Cancel/Add or staging bar: every tap already counts, and the floating X or swipe down closes the sheet.
      config.disabledCapabilities = [.selectionActions, .stagingArea]
    } else {
      config.selection = .ordered
    }
    let picker = PHPickerViewController(configuration: config)
    picker.delegate = self

    // Clean edge-to-edge photos tray with floating circular glass controls (Close top-left, Camera bottom-left).
    let sheet = UIViewController()
    sheet.view.backgroundColor = .systemBackground

    sheet.addChild(picker)
    sheet.view.addSubview(picker.view)
    picker.view.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      picker.view.topAnchor.constraint(equalTo: sheet.view.topAnchor),
      picker.view.bottomAnchor.constraint(equalTo: sheet.view.bottomAnchor),
      picker.view.leadingAnchor.constraint(equalTo: sheet.view.leadingAnchor),
      picker.view.trailingAnchor.constraint(equalTo: sheet.view.trailingAnchor),
    ])
    picker.didMove(toParent: sheet)

    let closeBtn = makeFloatingCircleButton(
      systemName: "xmark",
      size: 40,
      iconSize: 16,
      darkTint: true,
      accessibilityLabel: "Close photos",
      action: #selector(handleCloseTap)
    )
    let cameraBtn = makeFloatingCircleButton(
      systemName: "camera",
      size: 48,
      iconSize: 20,
      darkTint: false,
      accessibilityLabel: "Camera",
      action: #selector(handleCameraTap)
    )
    sheet.view.addSubview(closeBtn)
    sheet.view.addSubview(cameraBtn)
    NSLayoutConstraint.activate([
      closeBtn.topAnchor.constraint(equalTo: sheet.view.topAnchor, constant: 12),
      closeBtn.leadingAnchor.constraint(equalTo: sheet.view.leadingAnchor, constant: 12),
      closeBtn.widthAnchor.constraint(equalToConstant: 40),
      closeBtn.heightAnchor.constraint(equalToConstant: 40),

      cameraBtn.leadingAnchor.constraint(equalTo: sheet.view.leadingAnchor, constant: 16),
      cameraBtn.bottomAnchor.constraint(equalTo: sheet.view.safeAreaLayoutGuide.bottomAnchor, constant: -10),
      cameraBtn.widthAnchor.constraint(equalToConstant: 48),
      cameraBtn.heightAnchor.constraint(equalToConstant: 48),
    ])

    sheet.modalPresentationStyle = .pageSheet
    let bottomInset = presenter.view.safeAreaInsets.bottom
    let visualHeight = min(350, max(280, (presenter.view.bounds.height * 0.41).rounded()))
    trayHeight = visualHeight
    if let presentation = sheet.sheetPresentationController {
      if #available(iOS 16, *) {
        let keyboardId = UISheetPresentationController.Detent.Identifier("eevee.keyboard")
        let detentHeight = max(220, visualHeight - bottomInset)
        let keyboardDetent = UISheetPresentationController.Detent.custom(identifier: keyboardId) { _ in detentHeight }
        presentation.detents = [keyboardDetent, .large()]
        presentation.selectedDetentIdentifier = keyboardId
        presentation.largestUndimmedDetentIdentifier = keyboardId
        presentation.prefersScrollingExpandsWhenScrolledToEdge = false
        presentation.preferredCornerRadius = 32
      } else {
        presentation.detents = [.medium(), .large()]
      }
      presentation.prefersGrabberVisible = false
      presentation.delegate = self
    }
    host = sheet
    // The keyboard goes, so the photo tray takes the keyboard's place directly under the composer.
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    send("onHeight", ["height": visualHeight, "duration": 280])
    presenter.present(sheet, animated: true) { [weak self] in
      self?.presentedAt = Date()
    }
    let link = CADisplayLink(target: self, selector: #selector(trackSheet))
    link.add(to: .main, forMode: .common)
    self.link = link
  }

  /** While a swipe drags the sheet down, reports its on-screen height every frame so the composer rides with it like it does with the keyboard. */
  @objc private func trackSheet() {
    guard !finished, #available(iOS 16, *), let host = host,
          presentedAt < Date(),
          let sheet = host.sheetPresentationController,
          sheet.selectedDetentIdentifier == UISheetPresentationController.Detent.Identifier("eevee.keyboard"),
          let container = host.presentationController?.containerView,
          let frame = host.view.superview?.layer.presentation()?.frame ?? host.presentationController?.presentedView?.layer.presentation()?.frame
    else { return }
    let visible = max(0, min(trayHeight, container.bounds.height - frame.minY))
    if abs(visible - lastTracked) < 0.5 { return }
    // Only while dragged below its resting height; at rest the regular events apply.
    if visible >= trayHeight - 0.5 && lastTracked < 0 { return }
    lastTracked = visible >= trayHeight - 0.5 ? -1 : visible
    send("onHeight", ["height": visible >= trayHeight - 0.5 ? trayHeight : visible, "duration": 0])
  }

  private func makeFloatingCircleButton(
    systemName: String,
    size: CGFloat,
    iconSize: CGFloat,
    darkTint: Bool,
    accessibilityLabel: String,
    action: Selector
  ) -> UIView {
    let container = UIView()
    container.translatesAutoresizingMaskIntoConstraints = false
    container.layer.shadowColor = UIColor.black.cgColor
    container.layer.shadowOpacity = darkTint ? 0.22 : 0.14
    container.layer.shadowRadius = 10
    container.layer.shadowOffset = CGSize(width: 0, height: 3)

    let effectView: UIVisualEffectView
    #if compiler(>=6.2)
    if #available(iOS 26.0, *) {
      let glass = UIGlassEffect()
      glass.isInteractive = true
      if darkTint {
        glass.tintColor = UIColor.black.withAlphaComponent(0.38)
      }
      effectView = UIVisualEffectView(effect: glass)
    } else {
      effectView = UIVisualEffectView(effect: UIBlurEffect(style: darkTint ? .systemThinMaterialDark : .systemChromeMaterial))
    }
    #else
    effectView = UIVisualEffectView(effect: UIBlurEffect(style: darkTint ? .systemThinMaterialDark : .systemChromeMaterial))
    #endif
    effectView.translatesAutoresizingMaskIntoConstraints = false
    effectView.clipsToBounds = true
    effectView.layer.cornerRadius = size / 2
    effectView.layer.borderWidth = 1.0 / UIScreen.main.scale
    effectView.layer.borderColor = (darkTint ? UIColor.white.withAlphaComponent(0.18) : UIColor.black.withAlphaComponent(0.08)).cgColor

    let button = UIButton(type: .system)
    button.translatesAutoresizingMaskIntoConstraints = false
    let symbolConfig = UIImage.SymbolConfiguration(pointSize: iconSize, weight: .medium)
    button.setImage(UIImage(systemName: systemName, withConfiguration: symbolConfig), for: .normal)
    button.tintColor = darkTint ? .white : .label
    button.accessibilityLabel = accessibilityLabel
    button.addTarget(self, action: action, for: .touchUpInside)

    effectView.contentView.addSubview(button)
    container.addSubview(effectView)
    NSLayoutConstraint.activate([
      effectView.topAnchor.constraint(equalTo: container.topAnchor),
      effectView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
      effectView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
      effectView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
      button.topAnchor.constraint(equalTo: effectView.contentView.topAnchor),
      button.bottomAnchor.constraint(equalTo: effectView.contentView.bottomAnchor),
      button.leadingAnchor.constraint(equalTo: effectView.contentView.leadingAnchor),
      button.trailingAnchor.constraint(equalTo: effectView.contentView.trailingAnchor),
    ])
    return container
  }

  @objc private func handleCloseTap() {
    dismiss()
  }

  @objc private func handleCameraTap() {
    guard !finished else { return }
    host?.dismiss(animated: true) { [weak self] in
      self?.send("onAction", ["action": "camera"])
    }
    finish()
  }

  func dismiss() {
    guard !finished else { return }
    host?.dismiss(animated: true)
    finish()
  }

  func finish() {
    guard !finished else { return }
    finished = true
    link?.invalidate()
    link = nil
    send("onHeight", ["height": 0, "duration": 250])
    done()
  }

  // MARK: - PHPickerViewControllerDelegate

  /** Continuous: the whole selection, each time it changes. Otherwise: the batch, once, when Add or Cancel closes the picker. */
  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    var now = Set<String>()
    for result in results {
      let id = result.assetIdentifier ?? UUID().uuidString
      now.insert(id)
      if known.contains(id) { continue }
      send("onPick", ["id": id, "name": result.itemProvider.suggestedName ?? "Photo"])
      load(result.itemProvider, id: id)
    }
    if continuous {
      for id in known.subtracting(now) { send("onRemove", ["id": id]) }
      known = now
    } else {
      host?.dismiss(animated: true)
      finish()
    }
  }

  // MARK: - UISheetPresentationControllerDelegate

  /** A swipe down closed the sheet. */

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish()
  }

  func sheetPresentationControllerDidChangeSelectedDetentIdentifier(_ sheetPresentationController: UISheetPresentationController) {
    if #available(iOS 16, *) {
      let keyboardId = UISheetPresentationController.Detent.Identifier("eevee.keyboard")
      let h = sheetPresentationController.selectedDetentIdentifier == keyboardId ? trayHeight : 0
      send("onHeight", ["height": h, "duration": 240])
    }
  }

  // MARK: - Loading

  /** Reads the picked photo's file (from iCloud when it is only there) and makes an uploadable copy of it. */
  private func load(_ provider: NSItemProvider, id: String) {
    let send = self.send
    // A Live Photo also offers its bundle (still and video); take the still. HEIC, RAW and the rest become JPEG below.
    let type = provider.registeredTypeIdentifiers
      .compactMap { UTType($0) }
      .first { $0.conforms(to: .image) && !$0.identifier.contains("live-photo") } ?? .image
    let name = provider.suggestedName ?? "Photo"
    _ = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
      // The file is deleted when this returns, so its copy is made here.
      guard let url else {
        return send("onLoad", ["id": id, "error": error?.localizedDescription ?? "Could not read the photo."])
      }
      do {
        let photo = try Uploadable.make(from: url, type: UTType(filenameExtension: url.pathExtension) ?? type)
        send("onLoad", [
          "id": id,
          "uri": photo.url.absoluteString,
          "mime": photo.mime,
          "name": "\(name).\(photo.url.pathExtension)",
          "width": photo.width,
          "height": photo.height,
        ])
      } catch {
        send("onLoad", ["id": id, "error": error.localizedDescription])
      }
    }
  }
}

/**
 * A picked photo as the server takes it (PNG, JPEG, WebP or GIF, at most 8 MB). PNG, WebP and GIF go as they are (screenshots, an
 * animation). Everything else (HEIC, a Live Photo's still, RAW, JPEG) is redrawn upright as JPEG, at most 4096 px on its long side,
 * without its metadata, so no location leaves with it.
 */
struct Uploadable {
  let url: URL
  let mime: String
  let width: Int
  let height: Int

  private static let maxBytes = 8 * 1024 * 1024
  private static let maxSide = 4096
  private static let kept: [(UTType, String)] = [(.png, "image/png"), (.webP, "image/webp"), (.gif, "image/gif")]

  struct Failure: LocalizedError {
    let errorDescription: String?
  }

  static func make(from source: URL, type: UTType) throws -> Uploadable {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("dorks-photos", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let bytes = (try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? Int.max
    if let mime = kept.first(where: { type.conforms(to: $0.0) })?.1, bytes <= maxBytes {
      let copy = dir.appendingPathComponent(UUID().uuidString).appendingPathExtension(type.preferredFilenameExtension ?? "img")
      try FileManager.default.copyItem(at: source, to: copy)
      let size = pixelSize(of: copy)
      return Uploadable(url: copy, mime: mime, width: size.0, height: size.1)
    }
    guard let image = CGImageSourceCreateWithURL(source as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else {
      throw Failure(errorDescription: "This photo could not be read.")
    }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: maxSide,
    ]
    guard let drawn = CGImageSourceCreateThumbnailAtIndex(image, 0, options as CFDictionary) else {
      throw Failure(errorDescription: "This photo could not be read.")
    }
    let jpeg = dir.appendingPathComponent(UUID().uuidString).appendingPathExtension("jpg")
    guard let out = CGImageDestinationCreateWithURL(jpeg as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
      throw Failure(errorDescription: "This photo could not be converted.")
    }
    CGImageDestinationAddImage(out, drawn, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
    guard CGImageDestinationFinalize(out) else {
      throw Failure(errorDescription: "This photo could not be converted.")
    }
    return Uploadable(url: jpeg, mime: "image/jpeg", width: drawn.width, height: drawn.height)
  }

  /** A camera shot, drawn upright (its orientation applied) and at most `maxSide` on its long side, as JPEG. */
  static func jpeg(from image: UIImage) throws -> Uploadable {
    let scale = min(1, CGFloat(maxSide) / max(image.size.width, image.size.height))
    let size = CGSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let upright = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
    guard let data = upright.jpegData(compressionQuality: 0.85) else {
      throw Failure(errorDescription: "This photo could not be converted.")
    }
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("dorks-photos", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let url = dir.appendingPathComponent(UUID().uuidString).appendingPathExtension("jpg")
    try data.write(to: url)
    return Uploadable(url: url, mime: "image/jpeg", width: Int(size.width), height: Int(size.height))
  }

  private static func pixelSize(of url: URL) -> (Int, Int) {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return (0, 0) }
    return ((props[kCGImagePropertyPixelWidth] as? Int) ?? 0, (props[kCGImagePropertyPixelHeight] as? Int) ?? 0)
  }
}
