/**
 * Flat-skinned image lightbox ported from handlemotion/dorks (`@ramka/react/lightbox`),
 * without the bottom toolbar: View Transition morph from thumbnail, pinch/wheel/double-click
 * zoom, swipe/arrow navigation, left thumbnail column when multiple images exist,
 * top-right Close button, and Escape / pull-to-close.
 */

import { IconCrossSmall } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconCrossSmall';
import * as Lightbox from '@ramka/react/lightbox';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';

/** One image a lightbox can show. Give pixel size when known so the viewer fits and morphs cleanly. */
export interface LightboxImage {
  id: string;
  src: string;
  alt: string;
  caption?: string;
  width?: number;
  height?: number;
  thumb?: string;
}

const control =
  'inline-flex size-8 cursor-pointer items-center justify-center rounded-[8px] border-0 bg-transparent text-[var(--muted)] outline-none transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--link)] disabled:pointer-events-none disabled:opacity-30';

/** Left thumbnail column width when multiple images are present (56px thumbs + 24px gutters). */
const COLUMN = 104;

const IndexContext = createContext<LightboxImage[]>([]);

export function useLightboxImages() {
  return useContext(IndexContext);
}

export function ImageLightbox({
  images,
  label,
  children,
}: {
  images: LightboxImage[];
  label: string;
  children: ReactNode;
}) {
  const [index, setIndex] = useState(0);
  const multiple = images.length > 1;

  if (images.length === 0) {
    return <IndexContext.Provider value={images}>{children}</IndexContext.Provider>;
  }

  return (
    <Lightbox.Root count={images.length} onValueChange={(value) => setIndex(value)}>
      <IndexContext.Provider value={images}>{children}</IndexContext.Provider>
      <Lightbox.Portal>
        <Lightbox.Backdrop className="fixed inset-0 z-50 bg-[var(--bg)] opacity-0 transition-opacity duration-(--lightbox-vt-duration,300ms) data-open:opacity-[calc(1_-_var(--lightbox-pull-progress,0)*0.6)] data-open:starting:opacity-0 data-pulling:transition-none" />
        <Lightbox.Content aria-label={label} className="group/lb fixed inset-0 z-50 flex flex-col outline-none">
          <Lightbox.Slides
            preload={2}
            aria-roledescription="carousel"
            aria-label={label}
            className="flex-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {images.map((image, i) => (
              <Lightbox.Slide
                key={image.id}
                className="h-full min-w-full flex-[0_0_100%] pt-14 pr-14 pb-10"
                style={{ paddingLeft: multiple ? COLUMN : 56 }}
              >
                <Lightbox.Item
                  index={i}
                  caption={image.caption ?? image.alt}
                  aria-roledescription="slide"
                  aria-label={`${i + 1} of ${images.length}`}
                  className="size-full"
                >
                  <Lightbox.Zoom>
                    <SlideMedia image={image} />
                  </Lightbox.Zoom>
                </Lightbox.Item>
              </Lightbox.Slide>
            ))}
          </Lightbox.Slides>

          <div className="pointer-events-none fixed inset-x-0 top-0 flex h-14 items-center justify-end px-4 group-data-pulling/lb:opacity-0">
            <Lightbox.Close aria-label="Close" className={`pointer-events-auto ${control}`}>
              <IconCrossSmall size={20} aria-hidden="true" />
            </Lightbox.Close>
          </div>

          {multiple ? (
            <ThumbnailColumn images={images} index={Math.min(index, images.length - 1)} label={label} />
          ) : null}
        </Lightbox.Content>
      </Lightbox.Portal>
    </Lightbox.Root>
  );
}

function ThumbnailColumn({
  images,
  index,
  label,
}: {
  images: LightboxImage[];
  index: number;
  label: string;
}) {
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const thumb = column.current?.querySelector<HTMLElement>(`[data-thumb="${index}"]`);
    thumb?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [index]);

  return (
    <div
      ref={column}
      className="pointer-events-auto fixed top-14 bottom-10 left-0 overflow-y-auto [scrollbar-width:none] group-data-pulling/lb:opacity-0 [&::-webkit-scrollbar]:hidden"
      style={{ width: COLUMN }}
    >
      <Lightbox.ThumbnailGroup
        aria-label={`${label} thumbnails`}
        className="flex min-h-full flex-col items-center justify-center gap-2 py-1 ps-2"
      >
        {images.map((image, i) => (
          <Lightbox.Thumbnail
            key={image.id}
            index={i}
            data-thumb={i}
            aria-label={image.alt}
            className="relative block size-14 shrink-0 cursor-pointer rounded-[10px] bg-[var(--surface-muted)] p-0 outline-none before:pointer-events-none before:absolute before:-inset-1 before:rounded-[13px] before:border-2 before:border-transparent focus-visible:outline-2 focus-visible:outline-[var(--link)] data-active:before:border-[var(--ink)]"
          >
            <img
              src={image.thumb ?? image.src}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
              className="block size-full rounded-[10px] object-cover outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
            />
          </Lightbox.Thumbnail>
        ))}
      </Lightbox.ThumbnailGroup>
    </div>
  );
}

/**
 * Fits the media box to the image's natural dimensions once loaded so large screenshots
 * open cleanly fitted inside the viewport instead of overflowing.
 */
function SlideMedia({ image }: { image: LightboxImage }) {
  const [measured, setMeasured] = useState<{ width: number; height: number } | null>(null);
  const known = image.width && image.height ? { width: image.width, height: image.height } : null;
  const size = known ?? measured;

  return (
    <Lightbox.Media
      width={size?.width}
      height={size?.height}
      className="overflow-hidden rounded-[10px] outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
    >
      <img
        src={image.src}
        alt={image.alt}
        className="size-full object-contain select-none"
        draggable={false}
        onLoad={
          known
            ? undefined
            : (e) => {
                const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
                if (width > 0 && height > 0) {
                  setMeasured((prev) =>
                    prev?.width === width && prev.height === height ? prev : { width, height },
                  );
                }
              }
        }
      />
    </Lightbox.Media>
  );
}

export type ImageTriggerProps = ComponentProps<typeof Lightbox.Trigger>;

/** A thumbnail that opens the nearest `ImageLightbox` at `index` with View Transition morphing. */
export function ImageTrigger(props: ImageTriggerProps) {
  return <Lightbox.Trigger {...props} />;
}
