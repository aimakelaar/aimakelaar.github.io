import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "de AI Makelaar — Jouw Slimme Vastgoedpartner",
  description:
    "Doorlopend bijgewerkt overzicht van koopwoningen bij 30 makelaars in Nissewaard, Voorne-Putten, Albrandswaard, Rozenburg en omstreken.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="nl" data-theme="aimakelaar">
      <body>{children}</body>
    </html>
  );
}
