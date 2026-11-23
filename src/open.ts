import { spawn } from "node:child_process";

/** Abre el panel en el navegador por defecto. El servidor debe estar arrancado (npm start). */
const port = process.env.PANEL_PORT ?? process.env.PORT ?? "4517";
const url = `http://127.0.0.1:${port}`;

try {
  const res = await fetch(`${url}/api/health`);
  if (!res.ok) throw new Error(String(res.status));
} catch {
  console.error(`No responde ${url}. Arráncalo antes con: npm start`);
  process.exit(1);
}

const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
spawn(command, [url], { stdio: "ignore", detached: true }).unref();
console.log(`Abriendo ${url}`);
