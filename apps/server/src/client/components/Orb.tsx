export function EeveeOrb({ size = 'md' }: { size?: 'md' | 'sm' }) {
  return (
    <div
      className={`orb ${size === 'sm' ? 'orb-sm' : ''} select-none pointer-events-none`}
      aria-hidden="true"
    >
      <div className="orb-orange" />
      <div className="orb-cyan" />
      <div className="orb-rim-inner" />
      <div className="orb-rim-outer" />
    </div>
  );
}

export function DormantOrb() {
  return (
    <div className="orb-dormant select-none pointer-events-none" aria-hidden="true">
      <div className="orb-dormant-glow" />
      <div className="orb-dormant-rim" />
    </div>
  );
}
