import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Relative paths, so the built page also loads from app://sky/.
export default defineConfig({ base: "./", plugins: [react()] });
