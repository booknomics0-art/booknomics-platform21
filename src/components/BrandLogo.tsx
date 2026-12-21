type BrandLogoProps = {
  className?: string;
  iconClassName?: string;
  wordmarkClassName?: string;
};

/**
 * The same Booknomics emblem and wordmark used for favicons and social previews.
 *
 * Image weight (PageSpeed, Dec 2026): the emblem is displayed at most 40px
 * wide, so it uses the existing 192px /icon-192.png — the same artwork as
 * /booknomics-icon-512.png, visually identical at display size (39,828 bytes
 * vs 234,360). The 512px PNG is left in place: index.html JSON-LD still
 * points at it as the organisation logo. The 960px wordmark PNG is likewise
 * unchanged for now; a retina-sized 480px WebP (13 KB, quality 95) is ready
 * as a follow-up once it can be added to public/ (see the PR description).
 */
export const BrandLogo = ({
  className = "",
  iconClassName = "h-10 w-10",
  wordmarkClassName = "w-[140px] sm:w-[168px]",
}: BrandLogoProps) => (
  <span className={`inline-flex min-w-0 items-center gap-2 ${className}`}>
    <img
      src="/icon-192.png"
      alt=""
      aria-hidden="true"
      width={192}
      height={192}
      className={`${iconClassName} shrink-0 rounded-xl bg-[#fdfbf6] object-contain`}
    />
    <img
      src="/booknomics-wordmark.png"
      alt="Booknomics — Read · Apply · Transform"
      width={960}
      height={218}
      className={`${wordmarkClassName} h-auto min-w-0 rounded-sm bg-[#fdfbf6] object-contain`}
    />
  </span>
);
