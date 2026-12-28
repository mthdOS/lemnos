/** Three closed arches in line: the front one holds the action, and the two behind it can take over. */
const SMALL =
  "M0.5 15.5V5A4.5 4.5 0 0 1 6.5 0.757A4.5 4.5 0 0 0 3.5 5V15.5ZM3.5 15.5V5A4.5 4.5 0 0 1 9.5 0.757A4.5 4.5 0 0 0 6.5 5V15.5ZM6.5 15.5V5A4.5 4.5 0 0 1 15.5 5V15.5ZM6.5 11A4.5 4.5 0 1 1 15.5 11A4.5 4.5 0 1 1 6.5 11Z";
const LARGE =
  "M0.25 15.75V4.9A4.65 4.65 0 0 1 6.45 0.516A4.65 4.65 0 0 0 3.35 4.9V15.75ZM3.35 15.75V4.9A4.65 4.65 0 0 1 9.55 0.516A4.65 4.65 0 0 0 6.45 4.9V15.75ZM6.45 15.75V4.9A4.65 4.65 0 0 1 15.75 4.9V15.75ZM6.45 11.1A4.65 4.65 0 1 1 15.75 11.1A4.65 4.65 0 1 1 6.45 11.1Z";

/** Parade's logo in the colour of the text around it. It has two drawings, because the thin lines blur below 48 pixels. */
export function Parade({ size }: { size: number }) {
  const large = size >= 48;
  return (
    <svg
      aria-hidden="true"
      height={size}
      viewBox="0 0 16 16"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d={large ? LARGE : SMALL}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={large ? 0.5 : 1}
      />
    </svg>
  );
}
