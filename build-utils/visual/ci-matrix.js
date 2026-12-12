// What the `visual-devices` job publishes: one `<platform>=<json>` line per
// platform on stdout, appended to $GITHUB_OUTPUT, and on stderr what it decided
// — which legs it is capturing, and which it is skipping and why — so the run
// log says what the matrix covers without the outputs being readable there.
import { readDevices, matrixFor, ciMatrixOutputs, ciSkipReasons } from "./devices.js";

const devices = readDevices();
ciMatrixOutputs(devices).forEach((line) => console.log(line));

for (const platform of Object.keys(devices).sort()) {
    console.error(`${platform}: ${matrixFor(devices, platform).map((d) => d.label).join(", ")}`);
}
ciSkipReasons(devices).forEach((line) => console.error(line));
