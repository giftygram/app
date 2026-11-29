"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/cn";

const TABS = [
  { href: "/ops/reports/florists", label: "Florists" },
  { href: "/ops/reports/drivers/earnings", label: "Earnings" },
  { href: "/ops/reports/drivers", label: "Reliability" },
];

export function ReportTabs() {
  const pathname = usePathname();

  return (
    <nav className="flex gap-2">
      {TABS.map((tab) => {
        // Longest match wins: /ops/reports/drivers is a prefix of
        // /ops/reports/drivers/earnings, so a plain startsWith would light
        // up both tabs at once.
        const active =
          TABS.filter((t) => pathname.startsWith(t.href)).sort(
            (a, b) => b.href.length - a.href.length
          )[0]?.href === tab.href;
        return (
          <Link
            key={tab.href}
            href={tab.href}
            className={cn(
              "rounded-xl border px-3.5 py-2 text-sm font-semibold transition-colors",
              active
                ? "border-brand bg-brand-soft text-brand"
                : "border-line text-muted hover:border-brand hover:text-foreground"
            )}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
