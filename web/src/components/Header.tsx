import { navigate } from "../App";

export function Header({ dark }: { dark?: boolean }) {
  return (
    <header className={`site-header ${dark ? "dark" : ""}`}>
      <a
        href="/"
        className="brand"
        onClick={(e) => {
          e.preventDefault();
          navigate("/");
        }}
      >
        <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
          <rect width="32" height="32" rx="8" fill="#0b1330" stroke={dark ? "#2b3768" : "none"} />
          <path d="M9 7h7a9 9 0 0 1 0 18H9z" fill="#ff5c7a" />
        </svg>
        <span>DropDay</span>
      </a>
      <a
        href="/admin"
        className="header-link"
        onClick={(e) => {
          e.preventDefault();
          navigate("/admin");
        }}
      >
        Admin
      </a>
    </header>
  );
}
