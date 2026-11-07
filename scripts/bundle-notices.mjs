import { readFile, writeFile } from "node:fs/promises";

const packages = ["react", "react-dom", "scheduler", "lucide-react"];
const notices = await Promise.all(packages.map(async name => {
  const directory = new URL(`../node_modules/${name}/`, import.meta.url);
  const license = await readFile(new URL("LICENSE", directory), "utf8");
  return `${name}\n${license.trim()}`;
}));
await writeFile(new URL("../dist/third-party-notices.txt", import.meta.url), `${notices.join("\n\n")}\n`);
