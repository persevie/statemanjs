"use strict";

const active = (size) => Math.min(size, 128);
function eta(sent, size, bytesPerSecond) {
    return Math.max(0, Math.ceil((size - sent) / bytesPerSecond));
}
function uploadFixture(scan) {
    return {
        label: scan
            ? "Upload queue, total bytes sent"
            : "Upload queue, ETA of the changed file",
        profiles: [64, 4096].map((size) => ({ size, cadence: 1 })),
        count: 100,
        make: (size) => ({
            files: Array.from({ length: size }, (_, i) => ({
                id: i,
                sent: 0,
                bytesPerSecond: 1024 + i,
                info: { size: 65536 + i * 1024, name: "file-" + i },
            })),
        }),
        event(step, size) {
            const index = (step * 37) % active(size);
            return {
                index,
                sent: (Math.floor(step / active(size)) + 1) * 128 + index,
            };
        },
        edit(root, { index, sent }) {
            root.files[index].sent = sent;
        },
        replace(root, { index, sent }) {
            const files = root.files.slice();
            files[index] = { ...files[index], sent };
            return { files };
        },
        read({ files }, { index }) {
            if (scan) {
                let sent = 0;
                for (let i = 0; i < files.length; i++) sent += files[i].sent;
                return sent;
            }
            const file = files[index];
            return eta(file.sent, file.info.size, file.bytesPerSecond);
        },
        watches: (size) =>
            Array.from({ length: active(size) }, (_, i) => [
                "files",
                i,
                "sent",
            ]),
    };
}
module.exports = {
    uploadEta: uploadFixture(false),
    uploadScan: uploadFixture(true),
    eta,
};
