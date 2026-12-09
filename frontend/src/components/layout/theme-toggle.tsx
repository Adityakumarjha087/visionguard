"use client";
import { Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { Button } from "@/components/ui/button";

/**
 * One-click light/dark switch. The first visit follows the OS preference (next-themes "system");
 * a click stores an explicit choice in localStorage. next-themes injects a pre-paint script, so
 * the right theme class is on <html> before the first frame. Icons swap with the `dark:` variant,
 * so server and client markup are identical (no hydration mismatch).
 */
export function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label="Toggle dark mode"
      title="Toggle dark mode"
      data-testid="theme-toggle"
      onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
      className="relative rounded-full"
    >
      <Sun className="scale-100 rotate-0 text-amber-600 transition-transform duration-300 dark:scale-0 dark:-rotate-90" aria-hidden />
      <Moon className="absolute scale-0 rotate-90 text-cyan-300 transition-transform duration-300 dark:scale-100 dark:rotate-0" aria-hidden />
    </Button>
  );
}
