import "./globals.css";
export const metadata = { title: "Support Operations Console", description: "AI proposes. Policy and humans decide. Database enforces safety." };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (<html lang="en"><body>{children}</body></html>);
}
