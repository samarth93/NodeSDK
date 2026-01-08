self.onmessage = function (e) {
    if (e.data.type === 'process') {
        const rgba = new Uint8Array(e.data.rgba);
        const w = e.data.width;
        const h = e.data.height;

        const rgb = new Uint8Array(w * h * 3);
        for (let i = 0, j = 0; i < rgba.length; i += 4) {
            rgb[j++] = rgba[i];
            rgb[j++] = rgba[i + 1];
            rgb[j++] = rgba[i + 2];
        }

        self.postMessage({
            type: 'frame',
            data: rgb.buffer,
            width: w,
            height: h
        }, [rgb.buffer]);
    }
};
