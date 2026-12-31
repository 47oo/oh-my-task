/**
 * Crisp 16x16 sidebar icon matching DSH navigation row icon geometry.
 */
export function TaskIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x="2"
        y="2.25"
        width="12"
        height="11.5"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <path
        d="M4.6 6.2L5.85 7.45L8.15 5.05"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M9.75 6.25H11.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <circle cx="5.9" cy="10.2" r="1.05" fill="currentColor" />
      <path
        d="M8.75 10.2H11.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  )
}
