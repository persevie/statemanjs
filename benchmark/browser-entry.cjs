const { open } = require("./stores.cjs");
const { measure } = require("./scenario.cjs");
globalThis.runApplication = (name, id, profile, mode, frameCount) =>
    measure(open, name, id, profile, mode, frameCount);
