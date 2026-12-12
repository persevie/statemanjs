"use strict";

// The strings in the generated state are measured input: their lengths feed
// the checked reads, and the emoji and the euro sign keep two-byte text in the
// chat and editor workloads. Changing them changes what is measured.
const capacities = [128, 2_000, 20_000];
const profiles = (sizes = capacities, cadence = 1) =>
    sizes.map((size) => ({ size, cadence }));
const at = (step, size) => (step * 137) % size;
const rows = (size, make) => Array.from({ length: size }, (_, i) => make(i));
const readForm = (root, { index }) => {
    const value = root.fields[index].value;
    return value.length >= 5 && value.includes("@") ? value : "invalid";
};

function form(observed) {
    return {
        label: observed
            ? "Form with address subscribers"
            : "Form with input validation",
        profiles: profiles([16, 128, 1_024]),
        count: 48,
        make: (size) => ({
            fields: rows(size, (i) => ({ label: "Field " + i, value: "" })),
        }),
        event: (step, size) => ({
            index: at(step, size),
            value:
                step % 5 === 0
                    ? "draft " + step
                    : "name" + step + "@example.test",
        }),
        edit(root, { index, value }) {
            root.fields[index].value = value;
        },
        replace(root, { index, value }) {
            const fields = root.fields.slice();
            fields[index] = { ...fields[index], value };
            return { fields };
        },
        read: readForm,
        watches: observed
            ? (size) =>
                  rows(Math.min(size / 2, 128), (i) => ["fields", i, "value"])
            : undefined,
    };
}

const catalog = {
    label: "Catalog, filter and stock",
    profiles: [...profiles(capacities, 8), ...profiles([2_000, 20_000])],
    count: 24,
    make: (size) => ({
        items: rows(size, (i) => ({
            id: i,
            available: i % 4 !== 0,
            title: "Item " + i,
            price: (i % 251) + 1,
            stock: i % 17,
        })),
    }),
    event: (step, size) => ({ index: at(step, size) }),
    edit(root, { index }) {
        root.items[index].stock++;
    },
    replace(root, { index }) {
        const items = root.items.slice();
        items[index] = { ...items[index], stock: items[index].stock + 1 };
        return { items };
    },
    read({ items }) {
        let total = 0;
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.available && item.stock > 0)
                total += item.price * item.stock;
        }
        return total;
    },
    version: true,
};

const cart = {
    label: "Cart, total recalculation, coupon change",
    profiles: profiles([12, 128, 1_024]),
    count: 48,
    make: (size) => ({
        items: rows(size, (i) => ({
            title: "SKU " + i,
            qty: 1,
            cents: 399 + i,
        })),
        coupon: null,
    }),
    event: (step, size) => ({
        index: at(step, size),
        coupon:
            step % 12 === 0 ? (step % 24 === 0 ? "SAVE10" : null) : undefined,
    }),
    edit(root, { index, coupon }) {
        if (coupon === undefined) root.items[index].qty++;
        else root.coupon = coupon;
    },
    replace(root, { index, coupon }) {
        if (coupon !== undefined) return { ...root, coupon };
        const items = root.items.slice();
        items[index] = { ...items[index], qty: items[index].qty + 1 };
        return { ...root, items };
    },
    read(root) {
        let subtotal = 0;
        for (const line of root.items) subtotal += line.qty * line.cents;
        return root.coupon ? Math.floor(subtotal * 0.9) : subtotal;
    },
    version: true,
};

const dictionary = {
    label: "Normalized catalog, insertion and removal",
    profiles: profiles(capacities),
    count: 32,
    make: (size) => ({
        records: Object.fromEntries(
            rows(size, (i) => [
                "product-" + i,
                { text: "item " + i, enabled: true },
            ]),
        ),
    }),
    event: (step, size) => ({
        remove: "product-" + step,
        add: "product-" + (step + size),
        value: { text: "new item " + step, enabled: step % 2 === 0 },
    }),
    edit(root, { remove, add, value }) {
        delete root.records[remove];
        root.records[add] = { ...value };
    },
    replace(root, { remove, add, value }) {
        const records = { ...root.records };
        delete records[remove];
        records[add] = { ...value };
        return { records };
    },
    read({ records }, { remove, add }) {
        return (
            String(records[remove] === undefined) +
            ":" +
            records[add].text +
            ":" +
            records[add].enabled
        );
    },
};

const board = {
    label: "Kanban, card moves and window reads",
    profiles: profiles([128, 1_024, 4_096]),
    count: 30,
    make: (size) => ({
        columns: [
            rows(size, (i) => "T" + i),
            rows(size, (i) => "T" + (i + size)),
        ],
    }),
    event: (step, size) => ({
        from: step % 2,
        index: (step * 37) % (size - 1),
        target: (step * 17) % (size - 1),
    }),
    edit({ columns }, { from, index, target }) {
        const [card] = columns[from].splice(index, 1);
        columns[1 - from].splice(target, 0, card);
    },
    replace(root, event) {
        const columns = root.columns.slice();
        const source = columns[event.from];
        const card = source[event.index];
        columns[event.from] = source.toSpliced(event.index, 1);
        columns[1 - event.from] = columns[1 - event.from].toSpliced(
            event.target,
            0,
            card,
        );
        return { columns };
    },
    read({ columns }, { from, target }) {
        const destination = columns[1 - from];
        return (
            destination[target] +
            ":" +
            columns[from][0] +
            ":" +
            destination.length
        );
    },
};

const chat = {
    label: "Chat, bounded history and latest messages",
    profiles: profiles([128, 1_024, 8_192]),
    count: 36,
    make: (size) => ({
        messages: rows(size, (id) => ({
            id,
            text: "Message " + id,
            read: true,
        })),
    }),
    event: (step, size) => ({
        id: size + step,
        text: "new message 💬 " + step,
        read: false,
    }),
    edit({ messages }, next) {
        messages.shift();
        messages.push({ ...next });
    },
    replace(root, next) {
        const messages = root.messages.slice(1);
        messages.push({ ...next });
        return { messages };
    },
    read({ messages }) {
        let result = messages[0].id;
        for (let i = messages.length - 20; i < messages.length; i++) {
            const message = messages[i];
            if (!message.read) result += message.id + message.text.length;
        }
        return result;
    },
};

const document = {
    label: "Editor, string edit and local preview",
    profiles: profiles([256, 8_192, 131_072]),
    count: 56,
    make: (size) => ({
        document: { text: "€a\n ".repeat(size / 4), revision: 0 },
    }),
    event: (step, size) => ({
        offset: at(step, size),
        text: step % 2 ? "ñ" : "ł",
    }),
    edit(root, { offset, text }) {
        const entry = root.document;
        entry.text =
            entry.text.slice(0, offset) + text + entry.text.slice(offset + 1);
        entry.revision++;
    },
    replace(root, { offset, text }) {
        const entry = root.document;
        return {
            document: {
                text:
                    entry.text.substring(0, offset) +
                    text +
                    entry.text.substring(offset + 1),
                revision: entry.revision + 1,
            },
        };
    },
    read(root, { offset }) {
        const { text, revision } = root.document;
        return (
            text.slice(Math.max(0, offset - 8), offset + 16) + ":" + revision
        );
    },
};

function chain(depth, value) {
    let settings = { value, ready: true };
    for (let i = 0; i < depth; i++)
        settings = { child: settings, label: "Group " + i };
    return settings;
}

function replaceSetting(settings, depth, value) {
    if (depth === 0) return { ...settings, value };
    return {
        ...settings,
        child: replaceSetting(settings.child, depth - 1, value),
    };
}

const settings = {
    label: "Nested settings, JSON export",
    profiles: profiles([4, 12, 24], 4),
    count: 40,
    make: (size) => ({ settings: chain(size, 0), flags: [true, false, null] }),
    event: (step, size) => ({ depth: size, value: step + 1 }),
    edit({ settings }, { depth, value }) {
        let target = settings;
        for (let i = 0; i < depth; i++) target = target.child;
        target.value = value;
    },
    replace(root, { depth, value }) {
        return {
            ...root,
            settings: replaceSetting(root.settings, depth, value),
        };
    },
    read(root) {
        return JSON.stringify(root);
    },
    version: true,
};

const selection = {
    label: "Map and Set filters with update time",
    profiles: profiles(capacities, 2),
    count: 32,
    make: (size) => ({
        counts: new Map(rows(size, (i) => ["id-" + i, 0])),
        selected: new Set(rows(size, (i) => "id-" + i)),
        timestamp: new Date(0),
    }),
    event: (step, size) => ({
        key: "id-" + at(step, size),
        timestamp: (step + 1) * 1_000,
    }),
    edit(root, { key, timestamp }) {
        root.counts.set(key, root.counts.get(key) + 1);
        if (!root.selected.delete(key)) root.selected.add(key);
        root.timestamp = new Date(timestamp);
    },
    replace(root, { key, timestamp }) {
        const counts = new Map(root.counts);
        const selected = new Set(root.selected);
        counts.set(key, counts.get(key) + 1);
        if (selected.has(key)) selected.delete(key);
        else selected.add(key);
        return { counts, selected, timestamp: new Date(timestamp) };
    },
    read({ counts, selected, timestamp }, { key }) {
        return (
            counts.get(key) +
            ":" +
            selected.has(key) +
            ":" +
            selected.size +
            ":" +
            timestamp.toISOString()
        );
    },
    audit({ counts, selected, timestamp }) {
        return JSON.stringify([
            [...counts],
            [...selected],
            timestamp.toISOString(),
        ]);
    },
    replaceOnly: ["ReduxToolkit", "Valtio"],
};

function telemetry(Type, label, reduce = false) {
    const big = Type === BigInt64Array;
    const sum = (a, b) => (big ? a + Number(b % 4096n) : a + b);
    return {
        label,
        profiles: profiles([128, 4_096, 32_768], 4),
        count: 32,
        make: (size) => ({ readings: new Type(size) }),
        event: (step, size) => ({
            index: at(step, size),
            value: big
                ? BigInt(step + 1)
                : Type === Uint8Array
                  ? (step % 251) + 1
                  : (step + 1) * 0.25,
        }),
        edit({ readings }, { index, value }) {
            readings[index] = value;
        },
        replace({ readings }, { index, value }) {
            const next = readings.slice();
            next[index] = value;
            return { readings: next };
        },
        read({ readings }) {
            if (reduce) return readings.reduce(sum, 0);
            let result = 0;
            for (let i = 0; i < readings.length; i++)
                result = sum(result, readings[i]);
            return result;
        },
        audit: ({ readings }) => Array.from(readings, String).join(","),
        replaceOnly: ["ReduxToolkit", "MobX", "Valtio"],
    };
}

// Fixed sensor channels selected by the dashboard across every refresh.
const channelCount = 32768;
const channels = rows(128, (i) => at(2 * i, channelCount));
const floatChannels = {
    ...telemetry(Float64Array, "Telemetry dashboard, 128 selected channels"),
    profiles: profiles([channelCount], 4),
    read({ readings }) {
        return this.readChannels((i) => readings[i]);
    },
    readChannels(get) {
        let total = 0;
        for (const index of channels) total += get(index);
        return total;
    },
};

const packets = {
    label: "Packets, shared ArrayBuffer for DataView and Uint8Array",
    profiles: profiles([128, 4_096, 65_536]),
    count: 32,
    make(size) {
        const buffer = new ArrayBuffer(size);
        return { bytes: new Uint8Array(buffer), headers: new DataView(buffer) };
    },
    event: (step, size) => ({ index: at(step, size), value: (step % 251) + 1 }),
    edit(root, { index, value }) {
        root.headers.setUint8(index, value);
    },
    replace(root, { index, value }) {
        const buffer = root.bytes.slice().buffer;
        const headers = new DataView(buffer);
        headers.setUint8(index, value);
        return { bytes: new Uint8Array(buffer), headers };
    },
    read(root, { index }) {
        return (
            root.headers.getUint8(index) +
            ":" +
            root.bytes[index] +
            ":" +
            (root.headers.buffer === root.bytes.buffer)
        );
    },
    audit: ({ bytes }) => Array.from(bytes).join(","),
    replaceOnly: ["ReduxToolkit", "MobX"],
    unsupported: {
        Valtio: "The default proxy has no working native receiver for DataView",
    },
};

const { uploadEta, uploadScan } = require("./upload-fixtures.cjs");
module.exports = {
    uploadEta,
    uploadScan,
    form: form(false),
    observedForm: form(true),
    catalog,
    cart,
    dictionary,
    board,
    chat,
    document,
    settings,
    selection,
    floatIndexed: telemetry(
        Float64Array,
        "Float64Array telemetry, indexed loop",
    ),
    floatReduce: telemetry(
        Float64Array,
        "Float64Array telemetry, reduce",
        true,
    ),
    floatChannels,
    bigInt: telemetry(BigInt64Array, "Integer telemetry, BigInt64Array"),
    pixels: telemetry(Uint8Array, "Byte frame, Uint8Array"),
    packets,
};
