import type { Metadata } from "next";
// The font files are bundled with the app and served from our own server (no Google request).
import "@fontsource-variable/inter";
import "@fontsource-variable/montserrat";
import { BRAND } from "@/lib/brand";
import "./globals.css";

export const metadata: Metadata = {
  title: { template: `%s · ${BRAND.name}`, default: BRAND.name },
  description: `${BRAND.name}: staff and hiring.`,
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full">
      <body className="min-h-full bg-background text-fg">{children}</body>
    </html>
  );
}
