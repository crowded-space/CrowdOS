import React from 'react';

export type CrowSigilTone = 'auto' | 'dark' | 'light' | 'indigo' | 'custom';
export type CrowSigilDetail = 'full' | 'compact';

interface CrowSigilProps {
  size?: number | string;
  tone?: CrowSigilTone;
  detail?: CrowSigilDetail;
  bodyColor?: string;
  inkColor?: string;
  className?: string;
  'aria-hidden'?: boolean;
  'aria-label'?: string;
}

/**
 * Canonical Corvid Sigil path (fill-rule="evenodd") sourced from assets/corvid-sigil.svg.
 * Interior beak, eye, and feather details are native cutouts so the mark stays crisp on
 * any surface (dark, light, indigo, or workspace tiles) at any size.
 */
const CORVID_SIGIL_PATH =
  'M 398,228 C 424,202 470,194 514,201 C 536,185 574,183 614,193 C 656,204 686,238 698,286 C 706,322 707,364 702,398 C 709,426 708,468 692,512 C 672,562 630,600 576,626 C 572,652 570,676 565,698 L 632,775 C 654,783 684,784 703,790 C 711,793 715,799 715,805 C 703,800 688,801 668,804 C 642,806 614,807 585,805 C 580,804 579,802 584,798 C 594,792 605,787 611,779 L 541,704 C 538,686 536,668 532,652 C 516,663 502,672 490,680 L 491,705 L 545,777 C 558,784 570,790 577,798 C 579,802 577,805 570,805 C 550,806 522,806 497,804 C 492,803 492,800 497,796 C 507,790 518,785 524,778 L 465,711 L 453,701 C 410,733 362,766 312,796 C 322,775 332,755 340,735 C 286,778 230,822 174,853 C 154,862 138,861 129,855 C 125,850 128,841 136,828 C 172,770 214,708 265,646 C 250,650 238,652 226,653 C 258,612 296,568 342,516 C 354,502 365,490 374,478 C 414,424 466,368 525,332 C 526,312 520,292 508,274 C 492,250 458,236 426,231 C 414,230 404,229 398,228 Z ' +
  'M 410,227 Q 462,224 514,227 L 514,221 Q 462,218 410,227 Z ' +
  'M 515,204 Q 512,210 515,217 L 519,217 Q 516,210 518,204 Z ' +
  'M 517,218 L 520,221 C 519,229 524,235 533,235 C 542,235 548,229 548,222 Q 558,221 569,222 Q 542,214 517,218 Z ' +
  'M 528,220.5 C 529.6,220.5 530.8,221.7 530.8,223.2 C 530.8,224.7 529.6,225.8 528,225.8 C 526.4,225.8 525.2,224.7 525.2,223.2 C 525.2,221.7 526.4,220.5 528,220.5 Z ' +
  'M 527,321 Q 544,320 560,318 Q 544,316 527,318 Z ' +
  'M 529,329 Q 548,328 566,326 Q 548,323 529,325 Z ' +
  'M 528,335 Q 544,334 559,332 Q 544,330 528,332 Z ' +
  'M 632,266 C 665,308 686,356 688,406 C 690,454 667,510 616,562 C 674,513 697,456 695,405 C 693,354 671,305 632,266 Z ' +
  'M 674,376 Q 680,386 683,397 Q 684,386 677,376 Z ' +
  'M 670,402 Q 678,421 681,440 Q 683,420 674,402 Z ' +
  'M 645,394 Q 648,405 650,416 Q 652,405 648,394 Z ' +
  'M 494,378 C 546,358 594,362 614,394 C 629,419 621,463 590,510 C 547,574 464,644 366,718 C 472,652 556,581 599,515 C 631,466 639,417 623,389 C 599,353 546,349 494,378 Z ' +
  'M 382,482 C 422,471 458,451 488,424 C 454,444 418,463 382,482 Z ' +
  'M 292,590 C 378,552 468,499 548,434 C 464,491 374,544 292,590 Z ' +
  'M 504,458 Q 531,438 550,412 Q 526,433 504,458 Z ' +
  'M 308,593 Q 339,580 366,562 Q 336,574 308,593 Z ' +
  'M 262,646 C 344,607 436,553 524,484 C 432,545 340,599 262,646 Z ' +
  'M 538,494 Q 571,469 594,432 Q 564,463 538,494 Z ' +
  'M 254,718 C 350,665 464,597 568,512 C 459,589 346,657 254,718 Z ' +
  'M 374,734 Q 418,712 454,682 Q 413,706 374,734 Z ' +
  'M 146,840 C 183,807 215,773 242,738 C 210,768 178,801 146,840 Z ' +
  'M 168,844 C 205,816 241,783 272,748 C 236,777 200,809 168,844 Z ' +
  'M 196,834 Q 238,807 272,772 Q 233,801 196,834 Z ' +
  'M 554,624 Q 542,635 538,648 Q 548,638 554,624 Z ' +
  'M 666,794 Q 684,797 702,800 Q 685,793 666,791 Z';

/**
 * Vector Corvid Sigil aligned with the crowded-space brand system (`assets/corvid-sigil.svg`).
 * Dark & light modes are pure color inversions using evenodd cutouts:
 *  - dark surface  -> white silhouette (#FFFFFF)
 *  - light surface -> obsidian silhouette (#0A0A12)
 *  - auto          -> bound to CSS token --crow-body
 */
export function CrowSigil({
  size = 32,
  tone = 'auto',
  detail: _detail = 'full',
  bodyColor,
  inkColor: _inkColor,
  className = '',
  'aria-hidden': ariaHidden = true,
  'aria-label': ariaLabel,
}: CrowSigilProps) {
  let fillBody = bodyColor;

  if (!fillBody) {
    switch (tone) {
      case 'dark':
        fillBody = '#FFFFFF';
        break;
      case 'light':
        fillBody = '#0A0A12';
        break;
      case 'indigo':
        fillBody = '#FFFFFF';
        break;
      case 'custom':
        fillBody = 'currentColor';
        break;
      case 'auto':
      default:
        fillBody = 'var(--crow-body, #FFFFFF)';
        break;
    }
  }

  return (
    <svg
      viewBox="40 142 760 760"
      width={size}
      height={size}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`shrink-0 ${className}`}
      aria-hidden={ariaLabel ? undefined : ariaHidden}
      role={ariaLabel ? 'img' : undefined}
      aria-label={ariaLabel}
    >
      <path id="crow-sigil" fill={fillBody} fillRule="evenodd" d={CORVID_SIGIL_PATH} />
    </svg>
  );
}

interface CrowdOSWordmarkProps {
  height?: number;
  showOS?: boolean;
  tone?: 'auto' | 'dark' | 'light';
  className?: string;
}

/**
 * Canonical Crowded-Sans v1 SVG wordmark (`assets/wordmark.svg`):
 * `Crow` + electric indigo `d` (#635BFF) + `OS`.
 * Automatically inverts between dark and light themes via CSS tokens.
 */
export function CrowdOSWordmarkSvg({
  height = 20,
  showOS = true,
  tone = 'auto',
  className = '',
}: CrowdOSWordmarkProps) {
  const ink =
    tone === 'dark'
      ? '#FFFFFF'
      : tone === 'light'
        ? '#0A0A12'
        : 'var(--crow-body, #FFFFFF)';
  const accent = 'var(--crow-accent, #635BFF)';
  const viewWidth = showOS ? 616 : 402;
  const viewHeight = 104;

  return (
    <svg
      viewBox={`0 0 ${viewWidth} ${viewHeight}`}
      height={height}
      width={Math.round((height * viewWidth) / viewHeight)}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`shrink-0 ${className}`}
      role="img"
      aria-label={showOS ? 'Crowd OS' : 'Crowd'}
    >
      <g
        fill="none"
        stroke={ink}
        strokeWidth="9.5"
        strokeLinecap="butt"
        strokeLinejoin="round"
        transform="translate(9, 0)"
      >
        {/* C */}
        <path transform="translate(0,0)" d="M 68,18 H 18 Q 0,18 0,36 V 68 Q 0,86 18,86 H 68" />
        {/* r */}
        <path transform="translate(90,0)" d="M 0,86 V 53 Q 0,38 15,38 H 42" />
        {/* o */}
        <path
          transform="translate(148,0)"
          d="M 15,38 H 43 Q 58,38 58,53 V 71 Q 58,86 43,86 H 15 Q 0,86 0,71 V 53 Q 0,38 15,38 Z"
        />
        {/* w */}
        <path transform="translate(228,0)" d="M 2,38 L 18,86 H 24 L 39,42 L 54,86 H 60 L 76,38" />
        {/* d (Signature Electric Indigo) */}
        <path
          transform="translate(326,0)"
          stroke={accent}
          d="M 58,18 V 71 Q 58,86 43,86 H 15 Q 0,86 0,71 V 53 Q 0,38 15,38 H 58"
        />
        {showOS && (
          <>
            {/* O */}
            <path
              transform="translate(440,0)"
              d="M 18,18 H 52 Q 70,18 70,36 V 68 Q 70,86 52,86 H 18 Q 0,86 0,68 V 36 Q 0,18 18,18 Z"
            />
            {/* S */}
            <path
              transform="translate(532,0)"
              d="M 64,18 H 18 Q 0,18 0,35 Q 0,52 18,52 H 48 Q 66,52 66,69 Q 66,86 48,86 H 2"
            />
          </>
        )}
      </g>
    </svg>
  );
}

interface CrowdOSLockupProps {
  layout?: 'horizontal' | 'stacked';
  tone?: 'auto' | 'dark' | 'light';
  size?: 'sm' | 'md' | 'lg';
  showTagline?: boolean;
  className?: string;
}

/**
 * Full Crowd OS Brand Lockup matching sections 4 & 5 of the Brand Sheet:
 *  - horizontal: [Corvid Sigil] | [Crowd OS]
 *  - stacked:    [Corvid Sigil] above [Crowd OS]
 */
export function CrowdOSLockup({
  layout = 'horizontal',
  tone = 'auto',
  size = 'md',
  showTagline = false,
  className = '',
}: CrowdOSLockupProps) {
  const dims = {
    sm: { sigil: 26, wordmark: 16, dividerH: 'h-6', gap: 'gap-2.5' },
    md: { sigil: 34, wordmark: 20, dividerH: 'h-8', gap: 'gap-3.5' },
    lg: { sigil: 48, wordmark: 26, dividerH: 'h-11', gap: 'gap-4' },
  }[size];

  if (layout === 'stacked') {
    return (
      <div className={`inline-flex flex-col items-center text-center select-none ${className}`}>
        <CrowSigil size={dims.sigil} tone={tone} detail="full" />
        <div className="mt-3">
          <CrowdOSWordmarkSvg height={dims.wordmark} tone={tone} />
        </div>
        {showTagline && (
          <p className="mt-2 text-[10px] font-mono uppercase tracking-[0.22em] text-zinc-500">
            Intelligence · Coordination · Impact
          </p>
        )}
      </div>
    );
  }

  return (
    <div className={`inline-flex items-center select-none ${dims.gap} ${className}`}>
      <CrowSigil size={dims.sigil} tone={tone} detail={dims.sigil <= 24 ? 'compact' : 'full'} />
      <span
        aria-hidden="true"
        className={`w-px ${dims.dividerH} bg-zinc-800 shrink-0`}
      />
      <div className="flex flex-col justify-center">
        <CrowdOSWordmarkSvg height={dims.wordmark} tone={tone} />
        {showTagline && (
          <span className="mt-1 text-[9.5px] font-mono uppercase tracking-[0.2em] text-zinc-500 whitespace-nowrap">
            Intelligence · Coordination · Impact
          </span>
        )}
      </div>
    </div>
  );
}
