import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider } from "next-themes";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ThemeToggle } from "../layout/theme-toggle";

beforeAll(() => {
  // jsdom has no matchMedia; report a light OS preference.
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

function renderToggle() {
  return render(
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
      <ThemeToggle />
    </ThemeProvider>,
  );
}

describe("ThemeToggle", () => {
  it("switches between light and dark and persists the choice", async () => {
    renderToggle();
    const button = screen.getByRole("button", { name: "Toggle dark mode" });
    await userEvent.click(button);
    expect(document.documentElement).toHaveClass("dark");
    expect(window.localStorage.getItem("theme")).toBe("dark");
    await userEvent.click(button);
    expect(document.documentElement).not.toHaveClass("dark");
    expect(window.localStorage.getItem("theme")).toBe("light");
  });

  it("is keyboard accessible", async () => {
    renderToggle();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Toggle dark mode" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(document.documentElement).toHaveClass("dark");
  });
});
