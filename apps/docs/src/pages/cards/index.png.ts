import { readFile } from "node:fs/promises";
import type { APIRoute } from "astro";

/** The home page's image for shared links. It takes the place of the one that Sapling draws from the title and the logo. */
export const GET: APIRoute = async () =>
  new Response(await readFile("home-card.png"), { headers: { "Content-Type": "image/png" } });
