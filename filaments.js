// Bambu Lab filament catalog.
// Colour names + hex values taken from Bambu Lab's official
// "Filament Hex Code Table" PDFs (linked from each product page
// on store.bambulab.com / eu.store.bambulab.com).
// `finish` tunes the preview material per filament line:
// roughness / metalness / clearcoat / transmission (0..1).

export const FILAMENT_LINES = [
  {
    id: "pla-basic",
    name: "PLA Basic",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-basic-filament",
    finish: { roughness: 0.48, metalness: 0.0, clearcoat: 0.18, transmission: 0 },
    colors: [
      ["Jade White", "#FFFFFF"], ["Beige", "#F7E6DE"], ["Light Gray", "#D1D3D5"],
      ["Silver", "#A6A9AA"], ["Gray", "#8E9089"], ["Magenta", "#EC008C"],
      ["Pink", "#F55A74"], ["Hot Pink", "#F5547C"], ["Orange", "#FF6A13"],
      ["Pumpkin Orange", "#FF9016"], ["Gold", "#E4BD68"], ["Sunflower Yellow", "#FEC600"],
      ["Yellow", "#F4EE2A"], ["Bright Green", "#BECF00"], ["Bambu Green", "#00AE42"],
      ["Mistletoe Green", "#3F8E43"], ["Bronze", "#847D48"], ["Cocoa Brown", "#6F5034"],
      ["Brown", "#9D432C"], ["Maroon Red", "#9D2235"], ["Red", "#C12E1F"],
      ["Turquoise", "#00B1B7"], ["Cyan", "#0086D6"], ["Blue", "#0A2989"],
      ["Cobalt Blue", "#0056B8"], ["Purple", "#5E43B7"], ["Indigo Purple", "#482960"],
      ["Blue Grey", "#5B6579"], ["Dark Gray", "#545454"], ["Black", "#000000"],
    ],
  },
  {
    id: "pla-silk",
    name: "PLA Silk+",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-silk-upgrade",
    finish: { roughness: 0.3, metalness: 0.35, clearcoat: 0.5, transmission: 0 },
    colors: [
      ["White", "#FFFFFF"], ["Silver", "#C8C8C8"], ["Champagne", "#F3CFB2"],
      ["Pink", "#F7ADA6"], ["Rose Gold", "#BA9594"], ["Candy Red", "#D02727"],
      ["Gold", "#F4A925"], ["Mint", "#96DCB9"], ["Candy Green", "#018814"],
      ["Baby Blue", "#A8C6EE"], ["Blue", "#008BDA"], ["Purple", "#8671CB"],
      ["Titan Gray", "#5F6367"],
    ],
  },
  {
    id: "pla-matte",
    name: "PLA Matte",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-matte",
    finish: { roughness: 0.92, metalness: 0.0, clearcoat: 0.0, transmission: 0 },
    colors: [
      ["Ivory White", "#FFFFFF"], ["Bone White", "#CBC6B8"], ["Desert Tan", "#E8DBB7"],
      ["Latte Brown", "#D3B7A7"], ["Caramel", "#AE835B"], ["Terracotta", "#B15533"],
      ["Dark Brown", "#7D6556"], ["Dark Chocolate", "#4D3324"], ["Lilac Purple", "#AE96D4"],
      ["Sakura Pink", "#E8AFCF"], ["Mandarin Orange", "#F99963"], ["Lemon Yellow", "#F7D959"],
      ["Plum", "#950051"], ["Scarlet Red", "#DE4343"], ["Dark Red", "#BB3D43"],
      ["Dark Green", "#68724D"], ["Grass Green", "#61C680"], ["Apple Green", "#C2E189"],
      ["Ice Blue", "#A3D8E1"], ["Sky Blue", "#56B7E6"], ["Marine Blue", "#0078BF"],
      ["Dark Blue", "#042F56"], ["Ash Gray", "#9B9EA0"], ["Nardo Gray", "#757575"],
      ["Charcoal", "#000000"],
    ],
  },
  {
    id: "petg-basic",
    name: "PETG Basic",
    storeUrl: "https://eu.store.bambulab.com/en/products/petg-basic",
    finish: { roughness: 0.27, metalness: 0.0, clearcoat: 0.65, transmission: 0 },
    colors: [
      ["Red", "#D6001C"], ["Orange", "#FF671F"], ["Yellow", "#FCE300"],
      ["Purple", "#8A75D1"], ["Reflex Blue", "#001489"], ["Navy Blue", "#0086D6"],
      ["Misty Blue", "#688197"], ["Sunflower Yellow", "#FFB81C"], ["Green", "#009639"],
      ["Pine Green", "#034638"], ["Dark Brown", "#4F2C1D"], ["Bright Green", "#97D700"],
      ["Dark Beige", "#DBC8B6"], ["Black", "#000000"], ["Gray", "#7F7E83"],
      ["Hot Pink", "#F277C6"], ["White", "#FFFFFF"],
    ],
  },
  {
    id: "pla-translucent",
    name: "PLA Translucent",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-translucent",
    finish: { roughness: 0.35, metalness: 0.0, clearcoat: 0.25, transmission: 0.55 },
    colors: [
      ["Teal", "#009FA1"], ["Light Jade", "#96D8AF"], ["Blue", "#0047BB"],
      ["Mellow Yellow", "#F5DBAB"], ["Purple", "#8344B0"], ["Cherry Pink", "#F5B6CD"],
      ["Orange", "#F74E02"], ["Ice Blue", "#B8CDE9"], ["Red", "#B50011"],
      ["Lavender", "#B8ACD6"],
    ],
  },
  {
    id: "pla-marble",
    name: "PLA Marble",
    handle: "pla-marble",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-marble",
    finish: { roughness: 0.8, metalness: 0.0, clearcoat: 0.0, transmission: 0 },
    colors: [
      ["White Marble", "#F7F3F0"], ["Red Granite", "#AD4E38"],
    ],
  },
  {
    id: "pla-pure",
    name: "PLA Pure",
    handle: "pla-pure",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-pure",
    finish: { roughness: 0.5, metalness: 0.0, clearcoat: 0.15, transmission: 0 },
    colors: [
      ["Pure White", "#FFFFFF"], ["Absolute Black", "#000000"], ["Apricot", "#FFB673"],
      ["Baby Blue", "#A4DBE8"], ["Milky Pink", "#F7CED7"],
    ],
  },
  {
    id: "pla-sparkle",
    name: "PLA Sparkle",
    handle: "pla-sparkle",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-sparkle",
    finish: { roughness: 0.45, metalness: 0.25, clearcoat: 0.3, transmission: 0 },
    colors: [
      ["Classic Gold Sparkle", "#CEA629"], ["Slate Gray Sparkle", "#8E9089"],
      ["Crimson Red Sparkle", "#792B36"], ["Royal Purple Sparkle", "#483D8B"],
      ["Alpine Green Sparkle", "#3F5443"], ["Onyx Black Sparkle", "#2D2B28"],
    ],
  },
  {
    id: "pla-glow",
    name: "PLA Glow",
    handle: "pla-glow",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-glow",
    // Hex values are the daytime colours (per Bambu's hex table).
    finish: { roughness: 0.55, metalness: 0.0, clearcoat: 0.1, transmission: 0 },
    colors: [
      ["Glow Green", "#A1FFAC"], ["Glow Yellow", "#F8FF80"], ["Glow Pink", "#F17B8F"],
      ["Glow Blue", "#7AC0E9"], ["Glow Orange", "#FF9D5B"],
    ],
  },
  {
    id: "pla-galaxy",
    name: "PLA Galaxy",
    handle: "pla-galaxy",
    storeUrl: "https://eu.store.bambulab.com/en/products/pla-galaxy",
    finish: { roughness: 0.35, metalness: 0.3, clearcoat: 0.5, transmission: 0 },
    colors: [
      ["Brown", "#684A43"], ["Green", "#3B665E"], ["Nebulae", "#424379"], ["Purple", "#594177"],
    ],
  },
  {
    id: "abs",
    name: "ABS",
    storeUrl: "https://eu.store.bambulab.com/en/products/abs-filament",
    finish: { roughness: 0.45, metalness: 0.0, clearcoat: 0.2, transmission: 0 },
    colors: [
      ["White", "#FFFFFF"], ["Bambu Green", "#00AE42"], ["Olive", "#789D4A"],
      ["Azure", "#489FDF"], ["Navy Blue", "#0C2340"], ["Blue", "#0A2CA5"],
      ["Tangerine Yellow", "#FFC72C"], ["Orange", "#FF6A13"], ["Red", "#D32941"],
      ["Purple", "#AF1685"], ["Silver", "#87909A"], ["Black", "#000000"],
    ],
  },
  {
    id: "asa",
    name: "ASA",
    storeUrl: "https://eu.store.bambulab.com/en/products/asa-filament",
    finish: { roughness: 0.5, metalness: 0.0, clearcoat: 0.15, transmission: 0 },
    colors: [
      ["White", "#FFFAF2"], ["Gray", "#8A949E"], ["Red", "#E02928"],
      ["Green", "#00A6A0"], ["Blue", "#2140B4"], ["Black", "#000000"],
    ],
  },
];
