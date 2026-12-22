import type { Metadata } from "next";
import Script from "next/script";
import "./globals.css";
import "./styles/chat.css";
import "./styles/skills.css";
import "./styles/settings.css";
import "./styles/editor.css";
import "./styles/export.css";
import "./styles/guided.css";
import "./styles/path-picker.css";
import "./styles/prose.css";
import "./styles/responsive.css";
import { RouteFocusAnnouncer } from "@/components/layout/RouteFocusAnnouncer";
import { Sidebar } from "@/components/layout/Sidebar";
import { MAIN_CONTENT_ID } from "@/lib/ui/route-announcement";

export const metadata: Metadata = {
  title: process.env.NEXT_PUBLIC_APP_TITLE ?? "Skill Workshop RAG",
  description: "Claude Code CLI skill orchestration and RAG interface",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="app-shell">
        <RouteFocusAnnouncer />
        <a className="skip-link" href={`#${MAIN_CONTENT_ID}`} tabIndex={0}>
          Skip to main content
        </a>
        <Sidebar />
        <main className="app-main" id={MAIN_CONTENT_ID} tabIndex={-1}>
          {children}
        </main>
        {process.env.NODE_ENV === "production" && (process.env.VERCEL_ENV ?? "production") === "production" ? (
          <Script
            src="https://analytics.marksiazon.dev/script.js"
            data-website-id="edec4fff-ba94-4499-953a-76f70ffa3c8a"
            data-domains="aissistlab.vercel.app"
            strategy="afterInteractive"
          />
        ) : null}
      </body>
    </html>
  );
}
