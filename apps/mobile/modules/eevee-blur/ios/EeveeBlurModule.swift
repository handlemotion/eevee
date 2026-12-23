import ExpoModulesCore
import UIKit

public class EeveeBlurModule: Module {
  public func definition() -> ModuleDefinition {
    Name("EeveeBlur")
    View(TopEdgeBlurView.self) {}
  }
}

/// Blurs what scrolls beneath it: strongest at the top, sharp at the bottom. Each layer is shorter
/// and stronger than the last, and fades out through its own mask, so no edge shows between them.
class TopEdgeBlurView: ExpoView {
  private let layers = [
    BlurLayer(height: 1, strength: 0.05),
    BlurLayer(height: 0.92, strength: 0.1),
    BlurLayer(height: 0.82, strength: 0.18),
    BlurLayer(height: 0.7, strength: 0.3),
  ]

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    layers.forEach(addSubview)
    // iOS finishes paused animations in the background, which would leave the blur at full strength.
    NotificationCenter.default.addObserver(
      self, selector: #selector(refresh), name: UIApplication.willEnterForegroundNotification, object: nil)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    for layer in layers {
      layer.frame = CGRect(x: 0, y: 0, width: bounds.width, height: bounds.height * layer.height)
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    refresh()
  }

  @objc private func refresh() {
    layers.forEach { window == nil ? $0.stop() : $0.start() }
  }
}

/// UIKit has no blur radius, so this pauses the change from no effect to a full one part way.
private class BlurLayer: UIVisualEffectView {
  let height: CGFloat
  private let strength: CGFloat
  private var animator: UIViewPropertyAnimator?
  private let fade = GradientView()

  init(height: CGFloat, strength: CGFloat) {
    self.height = height
    self.strength = strength
    super.init(effect: nil)
    mask = fade
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  deinit { animator?.stopAnimation(true) }

  override func layoutSubviews() {
    super.layoutSubviews()
    fade.frame = bounds
  }

  func start() {
    stop()
    let animator = UIViewPropertyAnimator(duration: 1, curve: .linear) { [weak self] in
      self?.effect = UIBlurEffect(style: .regular)
    }
    animator.pausesOnCompletion = true
    animator.fractionComplete = strength
    self.animator = animator
  }

  func stop() {
    animator?.stopAnimation(true)
    animator = nil
    effect = nil
  }
}

private class GradientView: UIView {
  override class var layerClass: AnyClass { CAGradientLayer.self }

  init() {
    super.init(frame: .zero)
    let gradient = layer as! CAGradientLayer
    gradient.colors = [1, 1, 0.74, 0.26, 0].map { UIColor.black.withAlphaComponent($0).cgColor }
    gradient.locations = [0, 0.35, 0.58, 0.8, 1]
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
}
