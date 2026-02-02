// --- IMPORT LIBRARY ---
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config(); // Load file .env

// --- SETUP CONFIG ---
const app = express();
const port = process.env.PORT || 3000;

// Middleware (Satpam)
app.use(cors()); // Izinkan akses dari luar
app.use(express.json());

// Setup Multer (Penampung file sementara di RAM)
// Kita pakai memoryStorage agar file tidak perlu disimpan di hardisk server,
// tapi langsung diteruskan ke Telegram.
const upload = multer({ storage: multer.memoryStorage() });

// Setup Supabase
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// --- ROUTE 1: UPLOAD FILE ---
// Alur: React -> Server (sini) -> Telegram -> Database
app.post('/upload', upload.single('file'), async (req, res) => {
    try {
        const file = req.file;
        if (!file) return res.status(400).json({ error: 'Tidak ada file' });

        console.log(`Menerima file: ${file.originalname}`);

        // 1. Siapkan formulir untuk dikirim ke Telegram
        const formData = new FormData();
        formData.append('chat_id', process.env.TELEGRAM_CHAT_ID);
        // file.buffer adalah data mentah file dari RAM
        formData.append('document', file.buffer, file.originalname);

        // 2. Kirim ke Telegram API
        const tgResponse = await axios.post(
            `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendDocument`,
            formData,
            {
                headers: {
                    ...formData.getHeaders(), // Header khusus agar Telegram tahu ini file
                },
            }
        );

        // 3. Ambil file_id dari respon Telegram
        // Telegram merespon dengan JSON yang dalam. Kita butuh file_id nya.
        const telegramData = tgResponse.data.result.document;
        const fileId = telegramData.file_id;
        const parentId = req.body.parentId === 'null' ? null : req.body.parentId;

        // 4. Simpan metadata ke Supabase
        const { data, error } = await supabase
            .from('files')
            .insert([
                {
                    name: file.originalname,
                    size: file.size,
                    mime_type: file.mimetype,
                    tg_file_id: fileId,
                    parent_id: parentId,
                    is_folder: false
                }
            ]);

        if (error) throw error;

        res.json({ message: 'Upload Berhasil!', data });

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// --- ROUTE 2: LIST FILES (UPDATED) ---
// Alur: React minta daftar file -> Server ambil dari Database
app.get('/files', async (req, res) => {
    const { parentId } = req.query; // Ambil parameter parentId dari URL

    let query = supabase
        .from('files')
        .select('*')
        .order('is_folder', { ascending: false }) // Folder di atas, file di bawah
        .order('created_at', { ascending: false });

    // Filter logika:
    if (parentId && parentId !== 'null') {
        // Jika sedang buka folder tertentu
        query = query.eq('parent_id', parentId);
    } else {
        // Jika sedang di Home (cari yang parent_id nya NULL)
        query = query.is('parent_id', null);
    }

    const { data, error } = await query;

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// --- ROUTE 3: GET DOWNLOAD LINK ---
// Alur: User minta download -> Server minta link sementara ke Telegram -> Balikin Link ke User
app.get('/download/:fileId', async (req, res) => {
    try {
        const { fileId } = req.params;

        // Minta path file ke Telegram pakai getFile
        const response = await axios.get(
            `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`
        );

        const filePath = response.data.result.file_path;
        
        // Rakit URL download penuh
        const downloadUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${filePath}`;

        // Kirim URL ini ke frontend agar browser user bisa mendownloadnya
        res.json({ url: downloadUrl });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- ROUTE: CREATE FOLDER ---
// Folder hanyalah data di database, tidak perlu kirim apa-apa ke Telegram
app.post('/create-folder', async (req, res) => {
    try {
        const { name, parentId } = req.body;
        
        const { data, error } = await supabase
            .from('files')
            .insert([
                {
                    name: name,
                    is_folder: true,
                    parent_id: parentId || null, // null jika di Home
                    tg_file_id: 'folder', // placeholder
                    size: 0,
                    mime_type: 'folder'
                }
            ]);

        if (error) throw error;
        res.json({ message: 'Folder dibuat', data });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- ROUTE: DELETE FILE/FOLDER ---
app.delete('/files/:id', async (req, res) => {
    try {
        const { id } = req.params;

        // Perintah hapus ke Supabase
        const { error } = await supabase
            .from('files')
            .delete()
            .eq('id', id);

        if (error) {
            // Cek error spesifik (Foreign Key Constraint)
            // Error code 23503 biasanya berarti "Folder masih ada isinya"
            if (error.code === '23503') { 
                return res.status(400).json({ error: 'Folder tidak bisa dihapus karena masih ada isinya.' });
            }
            throw error;
        }

        res.json({ message: 'Berhasil dihapus' });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- ROUTE: PREVIEW FILE (Proxy Stream) ---
// Ini agar browser bisa menampilkan gambar tanpa mengekspos Token Bot
app.get('/view/:id', async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Ambil info file dari Database
        const { data: fileData, error } = await supabase
            .from('files')
            .select('*')
            .eq('id', id)
            .single();

        if (error || !fileData) return res.status(404).send('File not found');

        // 2. Minta alamat file asli ke Telegram
        const tgResponse = await axios.get(
            `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileData.tg_file_id}`
        );
        const filePath = tgResponse.data.result.file_path;
        const telegramUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${filePath}`;

        // 3. Stream file dari Telegram ke Browser User
        const response = await axios({
            method: 'get',
            url: telegramUrl,
            responseType: 'stream' // Penting: Mode streaming
        });

        // Set Header agar browser tahu ini gambar
        res.setHeader('Content-Type', fileData.mime_type);
        
        // Pipa (Pipe) data langsung ke user
        response.data.pipe(res);

    } catch (err) {
        console.error(err);
        res.status(500).send('Error streaming file');
    }
});

// --- JALANKAN SERVER ---
app.listen(port, () => {
    console.log(`Server berjalan di http://localhost:${port}`);
});

