import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// base "./" so the built panel works when dist/index.html is opened from any folder.
export default defineConfig({
  base: "./",
  plugins: [react()],
});
