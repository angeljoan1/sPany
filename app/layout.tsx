import type { Metadata } from "next";
import { Figtree } from "next/font/google";
import "./globals.css";

const figtree = Figtree({
  variable: "--font-figtree",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: 'sPany',
  description: 'Gestor de contrasenyes segur',
  manifest: '/manifest.json', 
  icons: {
    icon: '/icon-192.png', // Icono para la pestaña del navegador
    apple: '/icon-192.png', // Icono para dispositivos Apple
  },
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="ca"
      className={`${figtree.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
