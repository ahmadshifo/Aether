// Member 2: the Aether brand: a black square with two white rounded eyes, and the Pirata One wordmark.
// The Aether logo mark. Used in the nav and login page.
export function Mark({ size = 40 }) {
  return <span className={`mark mark-${size}`} aria-hidden="true"><span /><span /></span>;
}

// The "Aether" wordmark.
export function Wordmark() {
  return <span className="wordmark">Aether</span>;
}
