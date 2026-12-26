/**
 * Compact variants of Eevee's speech orb for sidebar, header pill, and message rail avatars.
 */
export function MiniOrb({
  size = 'xs',
  live = false,
  dark = false,
}: {
  size?: 'call' | 'call-stage' | 'sm' | 'xs' | '2xs';
  live?: boolean;
  dark?: boolean;
}) {
  const sizeClass =
    size === 'call-stage'
      ? 'orb-call-stage'
      : size === 'call'
        ? 'orb-call'
        : size === 'sm'
          ? 'orb-sm'
          : size === '2xs'
            ? 'orb-2xs'
            : 'orb-xs';
  return (
    <div
      className={`orb ${sizeClass} ${dark ? 'orb-dark ' : ''}select-none pointer-events-none ${
        live
          ? size === 'call' || size === 'call-stage'
            ? 'orb-call-live'
            : 'ring-2 ring-[var(--accent-ring)] ring-offset-1 ring-offset-transparent'
          : ''
      }`}
      aria-hidden="true"
    >
      <div className="orb-orange" />
      <div className="orb-cyan" />
      <div className="orb-rim-inner" />
      <div className="orb-rim-outer" />
    </div>
  );
}
