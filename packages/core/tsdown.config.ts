import { defineConfig } from "tsdown"

export default defineConfig({
	entry: {
		index: "src/index.ts",
	},
	format: ["esm"],
	dts: true,
	fixedExtension: false,
	// Keep declaration entry filenames unhashed (index.d.ts); rolldown-plugin-dts emits them through chunkFileNames.
	hash: false,
})
