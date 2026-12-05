import type { Metadata } from "next";
import { StagingBanner } from "@/components/StagingBanner";
import "./globals.css";

export const metadata: Metadata = {
  title: "AHL Messaging",
  description: "Internal WhatsApp dashboard for American Hairline and Alchemane",
  // Internal staff app — block search engines from indexing or previewing.
  robots: { index: false, follow: false, nocache: true },
  icons: {
    icon: [
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
    ],
    shortcut: "/favicon.ico",
    apple: "/apple-touch-icon.png",
  },
  manifest: "/site.webmanifest",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <link
          rel="stylesheet"
          href="https://rsms.me/inter/inter.css"
        />
      </head>
      <body>
        <StagingBanner />
        {children}
      </body>
    </html>
  );
}
