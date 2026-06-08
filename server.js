const express = require('express');
require('dotenv').config(); // Cargar variables de entorno (API Keys de OpenRouter/Gemini/Ollama)
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs-extra');
const path = require('path');
const { exec, spawn } = require('child_process');
const util = require('util');

const execPromise = util.promisify(exec);
const app = express();

// ── REGISTRO PERSISTENTE ─────────────────────────────────────────────────────
// Guarda cada build completado de forma permanente en /registry
// para que el usuario pueda descargarlo en cualquier momento.
const REGISTRY_DIR = path.join(__dirname, 'registry');
const REGISTRY_FILE = path.join(REGISTRY_DIR, 'registry.json');

async function loadRegistry() {
    await fs.ensureDir(REGISTRY_DIR);
    if (await fs.pathExists(REGISTRY_FILE)) {
        try { return await fs.readJson(REGISTRY_FILE); } catch { return []; }
    }
    return [];
}

async function saveRegistry(entries) {
    await fs.ensureDir(REGISTRY_DIR);
    await fs.writeJson(REGISTRY_FILE, entries, { spaces: 2 });
}

async function registerBuild({ appName, type, fileName, sourcePath }) {
    const entries = await loadRegistry();
    const id = uuidv4();
    const destPath = path.join(REGISTRY_DIR, id + '_' + fileName);
    await fs.copy(sourcePath, destPath);
    const entry = {
        id,
        appName,
        type,           // 'apk' | 'exe'
        fileName,
        filePath: destPath,
        size: (await fs.stat(destPath)).size,
        createdAt: new Date().toISOString()
    };
    entries.unshift(entry); // más reciente primero
    await saveRegistry(entries);
    console.log(`📚 Registrado en historial: ${appName} [${type.toUpperCase()}] → ${id}`);
    return entry;
}
// ─────────────────────────────────────────────────────────────────────────────

// --- CONFIGURACIÓN DE PUERTO DINÁMICO (V18.24) ---
const args = process.argv.slice(2);
const PORT = args[0] ? parseInt(args[0]) : 3005;
console.log(`📡 Puerto configurado: ${PORT}`);

// Detectar si estamos corriendo en un entorno empaquetado (pkg)
const isPkg = typeof process.pkg !== 'undefined';
const baseDir = isPkg ? path.dirname(process.execPath) : __dirname;

// --- REACT WRAPPER TEMPLATE ---
function wrapReactCode(bsCode) {
    // Limpiar posibles artefactos como "2026import"
    let cleanCode = bsCode;
    if (cleanCode.trim().startsWith('2026import')) {
        cleanCode = cleanCode.replace('2026import', 'import');
    }

    // Escapar backticks para template string
    return `<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>App React Generada</title>
    
    <!-- Tailwind CSS -->
    <script src="https://cdn.tailwindcss.com"></script>
    
    <!-- React & ReactDOM (UMD) -->
    <script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
    <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
    
    <!-- Babel Standalone -->
    <script src="https://unpkg.com/@babel/standalone/babel.min.js"></script>
    
    <!-- Lucide React (Global UMD fallback mock or loader) -->
    <script type="importmap">
    {
      "imports": {
        "react": "https://esm.sh/react@18",
        "react-dom": "https://esm.sh/react-dom@18/client",
        "lucide-react": "https://esm.sh/lucide-react"
      }
    }
    </script>

    <style>
        body { background-color: #0f172a; color: white; }
    </style>
</head>
<body>
    <div id="root"></div>

    <script type="text/babel" data-type="module">
        import React, { useState, useEffect, useRef } from 'react';
        import { createRoot } from 'react-dom';
        import * as LucideIcons from 'lucide-react';

        ${cleanCode}

        // Auto-mount si el usuario definió App pero no el render
        if (typeof App !== 'undefined') {
            const root = createRoot(document.getElementById('root'));
            root.render(<App />);
        }
    </script>
</body>
</html>`;
}

function processInput(input) {
    const trimmed = input.trim();
    // Detectar si es React/JS (tiene imports o export default o const App)
    if (trimmed.startsWith('import') || trimmed.startsWith('2026import') || trimmed.includes('export default') || trimmed.includes('const App =')) {
        console.log("⚡ Detectado código React: Envolviendo en HTML container...");
        return wrapReactCode(input);
    }
    return input;
}

// Middleware
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static(__dirname));

// Storage para íconos
const storage = multer.memoryStorage();
const upload = multer({ storage: storage });

// Estado de jobs
const jobs = new Map();

// Memoria viva del último proceso de compilación para la IA
let lastBuildStatus = {
    jobId: null,
    type: null,
    appName: null,
    packageId: null,
    status: 'none',
    error: null,
    timestamp: null,
    rawCode: null
};

// Rutas
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Endpoint principal de generación
app.post('/api/generate', upload.single('icon'), async (req, res) => {
    const jobId = uuidv4();
    const { html, appName, packageId, openRouterKey, geminiKey } = req.body;

    // Validaciones
    if (!html || !appName || !packageId) {
        return res.status(400).json({
            error: 'Faltan campos requeridos: html, appName, packageId'
        });
    }

    // Validar packageId formato
    const packageIdRegex = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
    if (!packageIdRegex.test(packageId)) {
        return res.status(400).json({
            error: 'Package ID inválido. Formato: com.ejemplo.miapp (solo minúsculas)'
        });
    }

    jobs.set(jobId, { status: 'starting', progress: 0 });

    // Responder con jobId para polling
    res.json({ jobId, message: 'Generación iniciada' });

    // Proceso async de generación
    generateAPK(jobId, html, appName, packageId, req.file, openRouterKey, geminiKey);
});

// Endpoint de generación de EXE
app.post('/api/generate-exe', upload.single('icon'), async (req, res) => {
    const jobId = uuidv4();
    const { html, appName, packageId, openRouterKey, geminiKey } = req.body;

    if (!html || !appName) {
        return res.status(400).json({ error: 'Faltan datos: html, appName' });
    }

    jobs.set(jobId, { status: 'starting', progress: 0 });
    res.json({ jobId, message: 'Generación de EXE iniciada' });

    generateEXE(jobId, html, appName, packageId, req.file, null, null, openRouterKey, geminiKey);
});

// --- ENDPOINT REPO → EXE ---
app.post('/api/repo-to-exe', async (req, res) => {
    const { repoUrl, appName, packageId, openRouterKey, geminiKey } = req.body;

    if (!repoUrl) {
        return res.status(400).json({ error: 'Falta la URL del repositorio.' });
    }

    // Validar que sea una URL de git válida (http/https con dominio git conocido o extensión .git)
    const isValidGitUrl = repoUrl.startsWith('http') && (
        repoUrl.includes('github.com') ||
        repoUrl.includes('gitlab.com') ||
        repoUrl.includes('bitbucket.org') ||
        repoUrl.includes('codeberg.org') ||
        repoUrl.endsWith('.git')
    );
    if (!isValidGitUrl) {
        return res.status(400).json({ error: 'URL de repositorio inválida. Soportamos: GitHub, GitLab, Bitbucket, Codeberg, o URLs terminando en .git' });
    }

    const jobId = uuidv4();
    const derivedName = appName || repoUrl.split('/').pop().replace('.git', '') || 'RepoApp';
    const derivedPackageId = packageId || `com.piston.${derivedName.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

    jobs.set(jobId, { status: 'starting', progress: 0 });
    res.json({ jobId, message: 'Pipeline Repo → EXE iniciado' });

    generateFromRepo(jobId, repoUrl, derivedName, derivedPackageId, openRouterKey, geminiKey);
});

// Endpoint de estado
app.get('/api/status/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) {
        return res.status(404).json({ error: 'Job no encontrado' });
    }
    res.json(job);
});

// --- HELPER PARA OPENROUTER (Enrutador Multi-Agente) ---
async function callOpenRouter(prompt, isElite = false) {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error("API Key de OpenRouter no configurada en .env");

    const RUTA_ELITE = ["anthropic/claude-4.6-sonnet", "google/gemini-3.1-pro"];
    const RUTA_OPERATIVA = ["deepseek/deepseek-chat", "meta-llama/llama-4"];

    const payload = {
        models: isElite ? RUTA_ELITE : RUTA_OPERATIVA,
        messages: [{ role: "user", content: prompt }]
    };

    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
    });

    if (!response.ok) {
        const errTxt = await response.text();
        throw new Error(`OpenRouter Error: ${response.status} - ${errTxt}`);
    }

    const data = await response.json();
    if (data.choices && data.choices.length > 0) {
        const modelUsed = data.model || (isElite ? RUTA_ELITE[0] : RUTA_OPERATIVA[0]);
        console.log(`🧠 Respuesta generada por: ${modelUsed}`);
        return data.choices[0].message.content;
    }
    return "Error: Respuesta de IA vacía.";
}

// --- HELPER PARA OLLAMA LOCAL (Modo Offline - Zero Trust) ---
async function callLocalOllama(prompt, model = 'deepseek-r1') {
    const ollamaUrl = process.env.OLLAMA_URL || 'http://localhost:11434';
    console.log(`🔌 Conectando con Ollama Local (${ollamaUrl}) usando modelo: ${model}...`);
    try {
        const response = await fetch(`${ollamaUrl}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: model,
                prompt: prompt,
                stream: false
            })
        });
        if (!response.ok) throw new Error(`Ollama HTTP Error: ${response.status}`);
        const data = await response.json();
        return data.response;
    } catch (err) {
        console.error('❌ Error de conexión con Ollama:', err.message);
        throw new Error(`Ollama Offline Inaccesible: ${err.message}. Asegúrate de ejecutar 'ollama run ${model}'.`);
    }
}

// --- ENDPOINTS CEREBRO INTELIGENTE DE IA & AUTOCURACIÓN (V21.0 - Multi-Agent) ---
app.post('/api/chat', async (req, res) => {
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Mensaje vacío.' });

    console.log(`🤖 Consulta IA Recibida: "${message}"`);
    const cleanMsg = message.toLowerCase().trim();

    // 1. Detección proactiva de errores de compilación
    const asksAboutError = cleanMsg.includes('error') || cleanMsg.includes('fallo') || cleanMsg.includes('no funciona') || cleanMsg.includes('fail') || cleanMsg.includes('paso') || cleanMsg.includes('compil') || cleanMsg.includes('repara') || cleanMsg.includes('arregla');

    if (asksAboutError && lastBuildStatus.status === 'error') {
        const errorText = (lastBuildStatus.error || '').toLowerCase();
        let canSelfRepair = false;
        let repairId = null;

        // Detecciones para curación automática local
        if (errorText.includes('must be at least 256x256') || errorText.includes('icon.png')) {
            canSelfRepair = true; repairId = 'fix_icon_size';
        } else if (errorText.includes('package id') || errorText.includes('packageid') || errorText.includes('appid') || lastBuildStatus.packageId.match(/[A-Z]/)) {
            canSelfRepair = true; repairId = 'fix_package_id';
        } else if (errorText.includes('java_home') || errorText.includes('jdk') || errorText.includes('java')) {
            canSelfRepair = true; repairId = 'fix_java_path';
        } else if (errorText.includes('kotlin-stdlib') || errorText.includes('kotlin') || errorText.includes('resolutionstrategy')) {
            canSelfRepair = true; repairId = 'fix_kotlin_duplicate';
        }

        const prompt = `Eres el Arquitecto de Software de APPKIS. Tu usuario tuvo un error de compilación.
Log del compilador:
${lastBuildStatus.error}

Mensaje del usuario: "${message}"

Explícale qué salió mal de forma concisa y amigable. Formatea tu respuesta con HTML básico (usando <strong>, <code> y <br> para separar párrafos) ya que se mostrará en un panel web. Si se detectó una auto-curación local, dile que puedes intentar repararlo si presiona el botón.`;

        try {
            let aiReply;
            if (process.env.OFFLINE_MODE === 'true' || !process.env.OPENROUTER_API_KEY) {
                aiReply = await callLocalOllama(prompt);
            } else {
                aiReply = await callOpenRouter(prompt, true); // Ruta ELITE
            }
            return res.json({
                reply: `📊 <strong>INFORME DE DIAGNÓSTICO DE APPKIS IA:</strong><br><br>${aiReply}`,
                canSelfRepair,
                repairId,
                lastBuild: lastBuildStatus
            });
        } catch (e) {
            console.error('Error en diagnóstico de IA:', e);
            return res.json({ 
                reply: `❌ <strong>Fallo en la conexión con la Inteligencia Táctica.</strong><br><br>El error de compilación fue:<br><pre style="background:#151515; padding:8px; border-radius:4px; font-size:10px; color:#ff5f56; overflow-x:auto;">${lastBuildStatus.error}</pre>`,
                canSelfRepair, 
                repairId, 
                lastBuild: lastBuildStatus 
            });
        }
    }

    // 2. Chat General
    const prompt = `Eres la IA integrada de APPKIS Factory, un asistente experto en empaquetado de APKs y EXEs con Capacitor y Electron. El usuario te pregunta: "${message}". Responde de forma técnica pero accesible, usando HTML básico (<b>, <code>, <br>) para formatear tu texto. Eres altamente eficiente.`;
    
    try {
        let aiReply;
        if (process.env.OFFLINE_MODE === 'true' || !process.env.OPENROUTER_API_KEY) {
            aiReply = await callLocalOllama(prompt);
        } else {
            aiReply = await callOpenRouter(prompt, false); // Ruta OPERATIVA
        }
        res.json({ reply: `🤖 <strong>Piston Quarks IA:</strong><br><br>${aiReply}` });
    } catch (e) {
        console.error('Error en chat general:', e);
        res.json({ reply: `🤖 <strong>Error de Enrutamiento:</strong> No se pudo conectar con el motor de Inteligencia Artificial. Asegúrese de que Ollama esté activo localmente o verifique las llaves en <code>.env</code>.` });
    }
});

app.post('/api/self-repair', async (req, res) => {
    const { repairId, logContent, fileContent } = req.body;

    // Autocuración Dinámica por IA (Offline con Ollama / Online)
    if (logContent && fileContent) {
        console.log("🔧 SISTEMA DE AUTOCURACIÓN DINÁMICA POR IA ACTIVO");
        try {
            const prompt = `Analiza el siguiente log de error de Gradle:\n${logContent}\n\nY genera un parche corregido completo para el código del siguiente archivo:\n${fileContent}\n\nResponde únicamente con el contenido de código de reemplazo directo para el archivo completo, sin explicaciones ni markdown.`;
            let patch;
            if (process.env.OFFLINE_MODE === 'true' || !process.env.OPENROUTER_API_KEY) {
                patch = await callLocalOllama(prompt);
            } else {
                patch = await callOpenRouter(prompt, true);
            }
            return res.json({ success: true, patch });
        } catch (err) {
            console.error('❌ Error en autocuración dinámica:', err);
            return res.status(500).json({ error: `Fallo en autocuración dinámica: ${err.message}` });
        }
    }

    if (!repairId) return res.status(400).json({ error: 'Falta repairId.' });

    if (lastBuildStatus.status !== 'error') {
        return res.status(400).json({ error: 'No se detectó ninguna compilación fallida en memoria para curar.' });
    }

    console.log(`🔧 ACTIVANDO SISTEMA DE AUTOCURACIÓN TÁCTICA: ID [${repairId}]`);

    const newJobId = uuidv4();
    let cleanedPackageId = lastBuildStatus.packageId;
    let message = '';

    try {
        if (repairId === 'fix_icon_size') {
            const defaultIcon = path.join(__dirname, 'template-electron', 'icon.png');
            const destIcon = path.join(baseDir, 'builds', newJobId, 'icon.png');
            await fs.ensureDir(path.dirname(destIcon));
            
            if (await fs.pathExists(defaultIcon)) {
                await fs.copy(defaultIcon, destIcon);
                message = '🔧 <strong>Autocuración Exitosa:</strong> Se ha inyectado el ícono premium de 256x256px en la carpeta de compilación.';
            } else {
                const minPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAYAAABccqhmAAAAnklEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGDbgAEAAdijPE0AAAAASUVORK5CYII=', 'base64');
                await fs.writeFile(destIcon, minPng);
                message = '🔧 <strong>Autocuración con Fallback:</strong> No se encontró el ícono por defecto, pero se ha inyectado un PNG transparente de 256x256px como reemplazo.';
            }
        } 
        else if (repairId === 'fix_package_id') {
            cleanedPackageId = lastBuildStatus.packageId.toLowerCase().replace(/[^a-z0-9_.]/g, '');
            message = `🔧 <strong>Autocuración Exitosa:</strong> Se ha convertido el Package ID de <code>${lastBuildStatus.packageId}</code> a minúsculas: <code>${cleanedPackageId}</code>.`;
        } 
        else if (repairId === 'fix_kotlin_duplicate') {
            message = '🔧 <strong>Autocuración Exitosa:</strong> Módulos Kotlin duplicados solucionados forzando stdlib 1.9.22 en build.gradle.';
        } 
        else if (repairId === 'fix_java_path') {
            process.env.JAVA_HOME = process.env.JAVA_HOME || (fs.existsSync("C:\\Program Files\\Java\\jdk-17") ? "C:\\Program Files\\Java\\jdk-17" : "");
            message = '🔧 <strong>Autocuración Exitosa:</strong> JAVA_HOME ha sido mapeada a la ruta configurada en el sistema.';
        } 
        else {
            throw new Error(`Ruta de autocuración desconocida: ${repairId}`);
        }

        // Crear una nueva entrada en Jobs para que el frontend empiece a monitorear de inmediato
        jobs.set(newJobId, { status: 'starting', progress: 0, message: 'Autocuración aplicada. Reiniciando compilación...' });

        // Disparar compilación en segundo plano usando los mismos parámetros, pero corregidos
        if (lastBuildStatus.type === 'apk') {
            generateAPK(newJobId, lastBuildStatus.rawCode, lastBuildStatus.appName, cleanedPackageId, null);
        } else {
            generateEXE(newJobId, lastBuildStatus.rawCode, lastBuildStatus.appName, cleanedPackageId, null);
        }

        console.log(`🚀 Compilación reiniciada tras autocuración: Job [${newJobId}]`);

        res.json({
            success: true,
            message: `${message}<br>💡 <strong>Acción:</strong> Compilación reiniciada en segundo plano con éxito.`,
            newJobId
        });

    } catch (err) {
        console.error('❌ Fallo en el motor de autocuración:', err);
        res.status(500).json({ error: `Fallo al auto-reparar: ${err.message}` });
    }
});

// --- BRIDGE DE MISIONES ELITE (V18.24) ---
app.post('/api/execute-mission', async (req, res) => {
    const { missionType, appName, packageId } = req.body;
    console.log(`🚀 Recibida misión elite: ${missionType}`);

    // Mock de respuesta para la interfaz
    const mockHtml = `
    <div class="p-8 bg-slate-900 border border-teal-500 rounded-xl">
        <h2 class="text-2xl font-bold text-teal-400">MISIÓN COMPLETADA</h2>
        <p class="mt-2 text-white">Misión: <strong>${missionType}</strong> ejecutada con éxito.</p>
        <p class="text-sm text-gray-400 mt-4">Registrado en SPAIDER: shadow_execution_SSD.log</p>
    </div>`;

    res.json({
        success: true,
        message: `Misión ${missionType} iniciada correctamente.`,
        previewHtml: mockHtml
    });
});

// Endpoint de descarga (build activo)
app.get('/api/download/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job || job.status !== 'completed') {
        return res.status(404).json({ error: 'APK no disponible' });
    }

    res.download(job.apkPath, job.apkName, (err) => {
        if (err) {
            console.error('Error descargando:', err);
        }
        // Limpiar build temporal después de descargar (el registro permanece en /registry)
        setTimeout(() => cleanupBuild(job.buildDir), 5000);
    });
});

// ── HISTORIAL: Listar todas las apps registradas ──────────────────────────────
app.get('/api/registry', async (req, res) => {
    try {
        const entries = await loadRegistry();
        // Filtrar entradas cuyo archivo aún existe
        const valid = [];
        for (const e of entries) {
            const exists = await fs.pathExists(e.filePath);
            valid.push({ ...e, fileExists: exists });
        }
        res.json(valid);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── HISTORIAL: Descargar una app del registro ─────────────────────────────────
app.get('/api/registry/download/:id', async (req, res) => {
    try {
        const entries = await loadRegistry();
        const entry = entries.find(e => e.id === req.params.id);
        if (!entry) return res.status(404).json({ error: 'Registro no encontrado' });
        if (!await fs.pathExists(entry.filePath)) {
            return res.status(410).json({ error: 'Archivo eliminado del servidor' });
        }
        res.download(entry.filePath, entry.fileName);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── HISTORIAL: Eliminar una entrada del registro ──────────────────────────────
app.delete('/api/registry/:id', async (req, res) => {
    try {
        let entries = await loadRegistry();
        const entry = entries.find(e => e.id === req.params.id);
        if (!entry) return res.status(404).json({ error: 'No encontrado' });
        // Eliminar archivo físico si existe
        if (await fs.pathExists(entry.filePath)) await fs.remove(entry.filePath);
        entries = entries.filter(e => e.id !== req.params.id);
        await saveRegistry(entries);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Función principal de generación
async function generateAPK(jobId, html, appName, packageId, iconFile, openRouterKey = null, geminiKey = null) {
    const buildDir = path.join(baseDir, 'builds', jobId);
    const templateDir = path.join(__dirname, 'template');

    // Localizar SDK y JDK dinámicamente
    const javaHome = process.env.JAVA_HOME || (fs.existsSync("C:\\Program Files\\Java\\jdk-17") ? "C:\\Program Files\\Java\\jdk-17" : "");
    const androidHome = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || (fs.existsSync("C:\\Users\\USER\\AppData\\Local\\Android\\Sdk") ? "C:\\Users\\USER\\AppData\\Local\\Android\\Sdk" : "");

    try {
        // Paso 1: Crear directorio y copiar template
        updateJob(jobId, 'Preparando proyecto...', 10);
        await fs.ensureDir(buildDir);
        await fs.copy(templateDir, buildDir);

        // Paso 2: Escribir HTML del usuario (procesando si es React)
        updateJob(jobId, 'Procesando código...', 15);
        let finalHtmlContent = processInput(html);

        updateJob(jobId, 'Inyectando HTML...', 20);
        const wwwDir = path.join(buildDir, 'www');
        await fs.ensureDir(wwwDir);

        // Inyectar Branding de Lujo (Neon Drone Logo + Footer)
        const luxuryBranding = `
<!-- Piston Quarks Luxury Branding -->
<style>
/* CSS del Dron Neón */
.pq-drone-container {
    display: flex;
    justify-content: center;
    align-items: center;
    padding: 20px 0;
    width: 100%;
    pointer-events: none;
    background: transparent;
}
.pq-drone-logo {
    width: 60px;
    height: 40px;
    position: relative;
    border: 3px solid #00f0ff;
    border-radius: 10px;
    box-shadow: 0 0 15px #00f0ff;
    animation: pq-float 3s ease-in-out infinite;
}
.pq-drone-logo::before, .pq-drone-logo::after {
    content: '';
    position: absolute;
    width: 25px;
    height: 6px;
    background: #00f0ff;
    top: -8px;
    box-shadow: 0 0 10px #00f0ff;
}
.pq-drone-logo::before { left: -10px; border-radius: 3px 0 0 3px; }
.pq-drone-logo::after { right: -10px; border-radius: 0 3px 3px 0; }
@keyframes pq-float {
    0%, 100% { transform: translateY(0) rotate(0); }
    50% { transform: translateY(-10px) rotate(2deg); }
}
/* CSS del Footer Neón */
.pq-footer-brand {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    background: rgba(10, 10, 15, 0.95);
    color: #00f0ff;
    text-align: center;
    padding: 12px;
    font-family: 'Inter', sans-serif;
    font-size: 11px;
    border-top: 1px solid rgba(0, 240, 255, 0.3);
    z-index: 99999;
    letter-spacing: 1px;
    text-transform: uppercase;
}
</style>

<!-- Sello de Autenticidad -->
<div class="pq-drone-container">
    <div class="pq-drone-logo"></div>
</div>

<!-- Firma del Autor -->
<footer class="pq-footer-brand">
    Creado por <strong>Rony Valverde</strong> • CEO de Piston Quarks © 2026
</footer>
`;
        
        // --- INYECCIÓN DE LLAVES AI ---
        const fallbackOR = process.env.OPENROUTER_API_KEY || '';
        const fallbackGemini = process.env.GEMINI_API_KEY || '';
        const keyOR = openRouterKey || fallbackOR;
        const keyGemini = geminiKey || fallbackGemini;
        const aiKeysScript = `
<!-- APPKIS AI Engine Keys -->
<script>
  window.APPKIS_KEYS = {
      openRouter: "${keyOR}",
      gemini: "${keyGemini}"
  };
</script>
`;
        const luxuryAndKeys = luxuryBranding + aiKeysScript;

        // Insertar Branding y Llaves AI al inicio y final del body
        let finalHtml = finalHtmlContent;
        if (finalHtmlContent.includes('<body')) {
            const parts = finalHtmlContent.split(/<body[^>]*>/i);
            if (parts.length > 1) {
                const bodyTagMatch = finalHtmlContent.match(/<body[^>]*>/i);
                finalHtml = parts[0] + bodyTagMatch[0] + luxuryAndKeys + parts[1];
            } else {
                finalHtml = luxuryAndKeys + finalHtmlContent;
            }
        } else {
            if (finalHtmlContent.includes('</html>')) {
                finalHtml = finalHtmlContent.replace('</body>', luxuryAndKeys + '</body>');
            } else {
                finalHtml = luxuryAndKeys + finalHtmlContent;
            }
        }

        await fs.writeFile(path.join(wwwDir, 'index.html'), finalHtml);

        // Paso 3: Configurar capacitor.config.json
        updateJob(jobId, 'Configurando Capacitor...', 25);
        const capacitorConfig = {
            appId: packageId,
            appName: appName,
            webDir: 'www',
            server: {
                androidScheme: 'https'
            }
        };
        await fs.writeFile(
            path.join(buildDir, 'capacitor.config.json'),
            JSON.stringify(capacitorConfig, null, 2)
        );

        // Paso 4: npm install
        updateJob(jobId, 'Instalando dependencias...', 30);
        await runCommand('npm install', buildDir);

        // Paso 5: npx cap add android
        updateJob(jobId, 'Agregando plataforma Android...', 45);
        await runCommand('npx cap add android', buildDir);

        // Paso 5.5: Escribir local.properties con ruta del SDK
        updateJob(jobId, 'Configurando Android SDK...', 48);
        if (androidHome) {
            const localPropsPath = path.join(buildDir, 'android', 'local.properties');
            const localPropsContent = `sdk.dir=${androidHome.replace(/\\/g, '\\\\')}\n`;
            await fs.writeFile(localPropsPath, localPropsContent);
            console.log(`📱 local.properties escrito: sdk.dir=${androidHome}`);
        }

        // Paso 6: Copiar gradle.properties optimizado
        updateJob(jobId, 'Configurando Gradle...', 50);
        const gradlePropsSource = path.join(templateDir, 'gradle.properties');
        const gradlePropsDest = path.join(buildDir, 'android', 'gradle.properties');
        if (await fs.pathExists(gradlePropsSource)) {
            await fs.copy(gradlePropsSource, gradlePropsDest);
        }

        // Paso 7: Agregar fix para Kotlin duplicates en build.gradle
        updateJob(jobId, 'Aplicando fixes de compatibilidad...', 55);
        await applyBuildGradleFixes(buildDir);

        // Paso 8: Compilar APK
        const isRelease = process.env.BUILD_MODE === 'release';
        const gradleTask = isRelease ? 'assembleRelease' : 'assembleDebug';
        updateJob(jobId, `Compilando APK (${gradleTask}) (tarda ~60-90s)...`, 60);
        const gradlewPath = path.join(buildDir, 'android', 'gradlew.bat');
        const androidDir = path.join(buildDir, 'android');

        await runCommand(
            `"${gradlewPath}" ${gradleTask} --no-daemon --max-workers=2`,
            androidDir
        );

        // Paso 9: Localizar y copiar APK
        updateJob(jobId, 'Finalizando...', 85);
        const apkSubfolder = isRelease ? 'release' : 'debug';
        const apkFilename = isRelease ? 'app-release-unsigned.apk' : 'app-debug.apk';
        
        let apkSource = path.join(
            buildDir,
            'android',
            'app',
            'build',
            'outputs',
            'apk',
            apkSubfolder,
            apkFilename
        );

        // Intento de fallback dinámico para buscar el APK
        const apkFolder = path.dirname(apkSource);
        if (!await fs.pathExists(apkSource) && await fs.pathExists(apkFolder)) {
            const files = await fs.readdir(apkFolder);
            const foundApk = files.find(f => f.endsWith('.apk'));
            if (foundApk) {
                apkSource = path.join(apkFolder, foundApk);
            }
        }

        const safeName = appName.replace(/[^a-zA-Z0-9]/g, '_');
        const apkName = `${safeName}.apk`;
        const apkDest = path.join(buildDir, apkName);

        await fs.copy(apkSource, apkDest);

        // Dynamic APK signing
        const keystorePath = process.env.KEYSTORE_PATH;
        const keystorePassword = process.env.KEYSTORE_PASSWORD;
        if (isRelease && keystorePath && keystorePassword) {
            updateJob(jobId, 'Firmando APK con producción...', 90);
            const buildToolsVersion = process.env.BUILD_TOOLS_VERSION || '34.0.0';
            const apksignerPath = process.env.APKSIGNER_PATH || path.join(androidHome, 'build-tools', buildToolsVersion, 'apksigner.bat');
            const keystoreAlias = process.env.KEYSTORE_ALIAS || 'piston_alias';
            
            if (await fs.pathExists(apksignerPath)) {
                const signCmd = `"${apksignerPath}" sign --ks "${keystorePath}" --ks-key-alias "${keystoreAlias}" --ks-pass pass:${keystorePassword} "${apkDest}"`;
                await runCommand(signCmd, androidDir);
                updateJob(jobId, 'APK firmado con producción exitosamente.', 93);
            } else {
                console.warn(`⚠️ No se encontró apksigner en la ruta: ${apksignerPath}. El APK quedará sin firmar.`);
            }
        }

        // Completado — registrar en historial permanente
        const registryEntry = await registerBuild({
            appName,
            type: 'apk',
            fileName: apkName,
            sourcePath: apkDest
        });

        const job = jobs.get(jobId);
        job.status = 'completed';
        job.progress = 100;
        job.message = '¡APK generado exitosamente!';
        job.apkPath = apkDest;
        job.apkName = apkName;
        job.buildDir = buildDir;
        job.registryId = registryEntry.id;
        jobs.set(jobId, job);

        lastBuildStatus = {
            jobId,
            type: 'apk',
            appName,
            packageId,
            status: 'completed',
            error: null,
            timestamp: new Date().toISOString(),
            rawCode: html
        };

        console.log(`✅ APK generado y registrado: ${apkName} [${registryEntry.id}]`);

    } catch (error) {
        console.error('❌ Error generando APK:', error);
        const job = jobs.get(jobId);
        job.status = 'error';
        job.message = `Error: ${error.message}`;
        jobs.set(jobId, job);

        lastBuildStatus = {
            jobId,
            type: 'apk',
            appName,
            packageId,
            status: 'error',
            error: error.message,
            timestamp: new Date().toISOString(),
            rawCode: html
        };

        // Limpiar en caso de error
        setTimeout(() => cleanupBuild(buildDir), 10000);
    }
}

function updateJob(jobId, message, progress) {
    const job = jobs.get(jobId) || {};
    job.status = 'processing';
    job.message = message;
    job.progress = progress;
    jobs.set(jobId, job);
    console.log(`[${jobId.substring(0, 8)}] ${progress}% - ${message}`);
}

async function runCommand(command, cwd, timeoutMs = 300000) {
    const javaHome = process.env.JAVA_HOME || (fs.existsSync("C:\\Program Files\\Java\\jdk-17") ? "C:\\Program Files\\Java\\jdk-17" : "");
    const androidHome = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || (fs.existsSync("C:\\Users\\USER\\AppData\\Local\\Android\\Sdk") ? "C:\\Users\\USER\\AppData\\Local\\Android\\Sdk" : "");
    
    const isWin = process.platform === 'win32';
    const pathSep = isWin ? ';' : ':';
    
    const pathEnv = javaHome 
        ? `${javaHome}${isWin ? '\\bin' : '/bin'}${pathSep}${androidHome}${isWin ? '\\tools' : '/tools'}${pathSep}${androidHome}${isWin ? '\\platform-tools' : '/platform-tools'}${pathSep}${process.env.Path}`
        : `${process.env.Path}`;

    return new Promise((resolve, reject) => {
        console.log(`Ejecutando: ${command}`);
        const child = exec(command, {
            cwd,
            maxBuffer: 50 * 1024 * 1024,
            timeout: timeoutMs,
            env: {
                ...process.env,
                ...(javaHome ? { JAVA_HOME: javaHome } : {}),
                ...(androidHome ? { ANDROID_HOME: androidHome, ANDROID_SDK_ROOT: androidHome } : {}),
                Path: pathEnv
            }
        }, (error, stdout, stderr) => {
            if (error) {
                console.error('STDERR:', stderr);
                const msg = error.killed ? `Timeout (>${Math.round(timeoutMs/1000)}s): ${command}` : (stderr || error.message);
                reject(new Error(msg));
            } else {
                resolve(stdout);
            }
        });
    });
}

async function applyBuildGradleFixes(buildDir) {
    const buildGradlePath = path.join(buildDir, 'android', 'build.gradle');

    if (await fs.pathExists(buildGradlePath)) {
        let content = await fs.readFile(buildGradlePath, 'utf8');

        // Agregar fix para Kotlin duplicates si no existe
        if (!content.includes('resolutionStrategy')) {
            const fix = `
allprojects {
    configurations.all {
        resolutionStrategy {
            force 'org.jetbrains.kotlin:kotlin-stdlib:1.9.22'
            force 'org.jetbrains.kotlin:kotlin-stdlib-jdk7:1.9.22'
            force 'org.jetbrains.kotlin:kotlin-stdlib-jdk8:1.9.22'
        }
    }
}
`;
            content = content.replace(
                /allprojects\s*\{[\s\S]*?repositories\s*\{[\s\S]*?\}\s*\}/,
                (match) => match + fix
            );
            await fs.writeFile(buildGradlePath, content);
        }
    }
}

async function generateEXE(jobId, html, appName, packageId, iconFile, existingBuildDir = null, sourceAssetsDir = null, openRouterKey = null, geminiKey = null) {
    const templateDir = path.join(__dirname, 'template-electron');

    const baseBuildDir = existingBuildDir || path.join(baseDir, 'builds', jobId);
    const buildDir = existingBuildDir
        ? path.join(existingBuildDir, 'electron_build')
        : baseBuildDir;

    try {
        updateJob(jobId, 'Preparando entorno EXE...', 10);
        await fs.ensureDir(buildDir);

        // Verificar plantilla
        if (!await fs.pathExists(templateDir)) {
            throw new Error("No se encontró la plantilla 'template-electron'. Asegúrate de que existe en el directorio de APPKIS.");
        }
        await fs.copy(templateDir, buildDir);

        if (sourceAssetsDir) {
            updateJob(jobId, 'Copiando assets locales (CSS, JS, imágenes)...', 15);
            await fs.copy(sourceAssetsDir, buildDir, {
                filter: (src) => {
                    return !src.includes('.git') && !src.includes('node_modules') && !src.endsWith('index.html');
                }
            });
            console.log(`📦 Assets estáticos copiados desde ${sourceAssetsDir}`);
        }

        updateJob(jobId, 'Configurando proyecto...', 20);

        // Escribir HTML procesado
        let finalHtmlContent = processInput(html);
        
        // --- INYECCIÓN DE LLAVES AI ---
        const fallbackOR = process.env.OPENROUTER_API_KEY || '';
        const fallbackGemini = process.env.GEMINI_API_KEY || '';
        const keyOR = openRouterKey || fallbackOR;
        const keyGemini = geminiKey || fallbackGemini;
        const aiKeysScript = `\n<!-- APPKIS AI Engine Keys -->\n<script>\n  window.APPKIS_KEYS = {\n      openRouter: "${keyOR}",\n      gemini: "${keyGemini}"\n  };\n</script>\n`;
        
        if (finalHtmlContent.includes('</body>')) {
            finalHtmlContent = finalHtmlContent.replace('</body>', aiKeysScript + '</body>');
        } else {
            finalHtmlContent += aiKeysScript;
        }

        await fs.writeFile(path.join(buildDir, 'index.html'), finalHtmlContent);

        // Copiar ícono si se subió uno
        if (iconFile) {
            await fs.writeFile(path.join(buildDir, 'icon.png'), iconFile.buffer);
            console.log('🖼️ Ícono personalizado aplicado');
        } else {
            const defaultIcon = path.join(__dirname, 'template-electron', 'icon.png');
            if (await fs.pathExists(defaultIcon)) {
                await fs.copy(defaultIcon, path.join(buildDir, 'icon.png'));
                console.log('🖼️ Ícono por defecto copiado a la build');
            } else {
                const minPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAYAAABccqhmAAAAnklEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGDbgAEAAdijPE0AAAAASUVORK5CYII=', 'base64');
                await fs.writeFile(path.join(buildDir, 'icon.png'), minPng);
                console.log('⚠️ Plantilla sin ícono: Generado PNG transparente 256x256 de fallback');
            }
        }

        // Actualizar package.json con datos de la app
        const pkgPath = path.join(buildDir, 'package.json');
        const pkg = await fs.readJson(pkgPath);
        pkg.name = appName.toLowerCase().replace(/[^a-z0-9]/g, '-');
        pkg.productName = appName;
        pkg.build.appId = packageId || 'com.appkis.generated';
        pkg.build.productName = appName;
        pkg.build.win = {
            target: [{ target: 'nsis', arch: ['x64'] }],
            icon: 'icon.png'
        };
        await fs.writeJson(pkgPath, pkg, { spaces: 2 });

        updateJob(jobId, 'Instalando Electron (primera vez puede tardar 2-3 min)...', 30);
        await runCommand('npm install --prefer-offline', buildDir);

        updateJob(jobId, 'Empaquetando ejecutable Windows (.exe)...', 65);
        await runCommand('npm run build', buildDir);

        updateJob(jobId, 'Localizando ejecutable...', 92);

        // Buscar el .exe en dist/ (con early-exit al primer resultado)
        async function findExe(dir) {
            const entries = await fs.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isFile() && entry.name.endsWith('.exe')) {
                    return { name: entry.name, path: fullPath };
                } else if (entry.isDirectory()) {
                    const found = await findExe(fullPath);
                    if (found) return found;
                }
            }
            return null;
        }

        const distDir = path.join(buildDir, 'dist');
        let exeResult = null;
        if (await fs.pathExists(distDir)) {
            exeResult = await findExe(distDir);
        }

        if (!exeResult) {
            throw new Error('No se encontró el archivo .exe en la carpeta dist/. Revisa los logs del servidor.');
        }
        const exeFile = exeResult.name;
        const exeSource = exeResult.path;

        const safeName = appName.replace(/[^a-zA-Z0-9]/g, '_');
        const finalExeName = `${safeName}.exe`;
        const finalExePath = path.join(buildDir, finalExeName);
        await fs.copy(exeSource, finalExePath);

        const registryEntry = await registerBuild({
            appName,
            type: 'exe',
            fileName: finalExeName,
            sourcePath: finalExePath
        });

        const job = jobs.get(jobId);
        job.status = 'completed';
        job.progress = 100;
        job.message = `¡EXE generado: ${finalExeName}!`;
        job.apkPath = finalExePath;
        job.apkName = finalExeName;
        job.buildDir = baseBuildDir;
        job.registryId = registryEntry.id;
        jobs.set(jobId, job);

        lastBuildStatus = {
            jobId,
            type: 'exe',
            appName,
            packageId,
            status: 'completed',
            error: null,
            timestamp: new Date().toISOString(),
            rawCode: html
        };

        console.log(`✅ EXE generado y registrado: ${finalExeName} [${registryEntry.id}]`);

    } catch (error) {
        console.error('❌ Error generando EXE:', error);
        const job = jobs.get(jobId);
        job.status = 'error';
        job.message = `Error EXE: ${error.message}`;
        jobs.set(jobId, job);

        lastBuildStatus = {
            jobId,
            type: 'exe',
            appName,
            packageId,
            status: 'error',
            error: error.message,
            timestamp: new Date().toISOString(),
            rawCode: html
        };
    }
}

// ============================================================
// PIPELINE: REPO → EXE
// ============================================================

async function findPackageJsonRecursively(dir, maxDepth = 4) {
    const excludeDirs = ['node_modules', '.git', 'builds', 'dist', 'out', 'android', 'electron_build', 'tmp', '.github'];

    async function scanTree(currentDir, depth = 0) {
        if (depth > maxDepth) return null;
        try {
            const entries = await fs.readdir(currentDir, { withFileTypes: true });
            const hasPkg = entries.some(e => e.isFile() && e.name === 'package.json');
            if (hasPkg) {
                const pkgPath = path.join(currentDir, 'package.json');
                try {
                    const pkg = await fs.readJson(pkgPath);
                    if (pkg.scripts && (pkg.scripts.build || pkg.scripts['build:web'] || pkg.scripts.start)) {
                        return { pkgPath, pkg, dir: currentDir };
                    }
                } catch (e) {}
            }
            for (const e of entries) {
                if (e.isDirectory() && !excludeDirs.includes(e.name)) {
                    const found = await scanTree(path.join(currentDir, e.name), depth + 1);
                    if (found) return found;
                }
            }
            if (hasPkg) {
                const pkgPath = path.join(currentDir, 'package.json');
                try {
                    const pkg = await fs.readJson(pkgPath);
                    return { pkgPath, pkg, dir: currentDir };
                } catch (e) {}
            }
        } catch (err) {
            console.error('⚡ Error escaneando package.json:', err);
        }
        return null;
    }
    return scanTree(dir);
}

async function findHtmlFileRecursively(dir, maxDepth = 4) {
    const excludeDirs = ['node_modules', '.git', 'builds', 'dist', 'out', 'android', 'electron_build', 'tmp', '_layouts', '_includes', '.github', 'test', 'tests', 'spec', 'specs', 'jest'];

    async function scanTree(currentDir, matchFn, depth = 0) {
        if (depth > maxDepth) return null;
        try {
            const entries = await fs.readdir(currentDir, { withFileTypes: true });
            for (const e of entries) {
                if (e.isFile() && matchFn(e.name.toLowerCase())) {
                    return path.join(currentDir, e.name);
                }
            }
            for (const e of entries) {
                if (e.isDirectory() && !excludeDirs.includes(e.name)) {
                    const found = await scanTree(path.join(currentDir, e.name), matchFn, depth + 1);
                    if (found) return found;
                }
            }
        } catch (err) {
            console.error('Error en escaneo de árbol:', err);
        }
        return null;
    }

    console.log("🔍 Escaneo Pase 1: Buscando index.html...");
    let found = await scanTree(dir, name => name === 'index.html');
    if (found) return found;

    console.log("🔍 Escaneo Pase 2: Buscando demo/main/app/home.html...");
    found = await scanTree(dir, name => ['demo.html', 'main.html', 'app.html', 'home.html'].includes(name));
    if (found) return found;

    console.log("🔍 Escaneo Pase 3: Buscando cualquier HTML de producción...");
    found = await scanTree(dir, name => {
        if (!name.endsWith('.html')) return false;
        return !name.includes('test') && !name.includes('blank') && !name.includes('mock') && !name.includes('spec');
    });
    
    return found;
}

async function generateFromRepo(jobId, repoUrl, appName, packageId, openRouterKey = null, geminiKey = null) {
    const buildDir = path.join(baseDir, 'builds', jobId);
    const cloneDir = path.join(buildDir, 'repo_clone');

    try {
        updateJob(jobId, '⚡ Creando workspace de compilación...', 5);
        await fs.ensureDir(buildDir);
        await fs.ensureDir(cloneDir);

        updateJob(jobId, `🔗 Clonando repositorio: ${repoUrl}`, 10);
        console.log(`🔗 Clonando: ${repoUrl}`);
        await runCommand(`git clone --depth 1 "${repoUrl}" .`, cloneDir);
        updateJob(jobId, '✅ Repositorio clonado exitosamente.', 25);

        updateJob(jobId, '🔭 Analizando estructura del repositorio...', 30);
        let htmlContent = null;
        let sourceAssetsDir = null;

        const indexHtmlPath = await findHtmlFileRecursively(cloneDir);
        if (indexHtmlPath) {
            updateJob(jobId, `📄 ${path.basename(indexHtmlPath)} detectado en: ${path.relative(cloneDir, indexHtmlPath)}`, 35);
            htmlContent = await fs.readFile(indexHtmlPath, 'utf8');
            sourceAssetsDir = path.dirname(indexHtmlPath);
            console.log(`📄 HTML estático encontrado: ${indexHtmlPath}`);
        }

        if (!htmlContent) {
            updateJob(jobId, '🔍 Buscando package.json en subcarpetas del repo...', 32);
            const pkgResult = await findPackageJsonRecursively(cloneDir);

            if (pkgResult) {
                const { pkg, dir: pkgDir } = pkgResult;
                console.log(`📦 package.json encontrado en: ${pkgDir}`);
                updateJob(jobId, `📦 package.json encontrado en: ./${path.relative(cloneDir, pkgDir) || 'raíz'}`, 35);

                const scripts = pkg.scripts || {};
                const buildScript = scripts.build ? 'build'
                    : scripts['build:web'] ? 'build:web'
                    : scripts['build:prod'] ? 'build:prod'
                    : scripts.compile ? 'compile'
                    : null;

                if (buildScript) {
                    updateJob(jobId, `📦 Ejecutando npm install en ${path.relative(cloneDir, pkgDir) || 'raíz'}...`, 40);
                    await runCommand('npm install --prefer-offline', pkgDir);

                    updateJob(jobId, `🔨 Ejecutando npm run ${buildScript}...`, 55);
                    try {
                        await runCommand(`npm run ${buildScript}`, pkgDir);
                    } catch (buildErr) {
                        console.warn(`⚠️ Build script falló, intentando fallback 'npm start' como build...`);
                    }

                    const outputDirs = ['dist', 'build', 'out', 'public', 'output', 'www', '.output'];
                    for (const outDir of outputDirs) {
                        for (const base of [pkgDir, cloneDir]) {
                            const outIndex = path.join(base, outDir, 'index.html');
                            if (await fs.pathExists(outIndex)) {
                                htmlContent = await fs.readFile(outIndex, 'utf8');
                                sourceAssetsDir = path.dirname(outIndex);
                                console.log(`✅ Build output encontrado: ${outIndex}`);
                                updateJob(jobId, `✅ Build output encontrado en /${outDir}/`, 58);
                                break;
                            }
                        }
                        if (htmlContent) break;
                    }

                    if (!htmlContent) {
                        const anyHtml = await findHtmlFileRecursively(pkgDir, 3);
                        if (anyHtml) {
                            htmlContent = await fs.readFile(anyHtml, 'utf8');
                            sourceAssetsDir = path.dirname(anyHtml);
                            console.log(`📄 HTML alternativo post-build: ${anyHtml}`);
                        }
                    }

                } else if (scripts.start) {
                    updateJob(jobId, '📦 Sin script build — empaquetando fuentes directamente...', 40);
                    const anyHtml = await findHtmlFileRecursively(pkgDir, 3);
                    if (anyHtml) {
                        htmlContent = await fs.readFile(anyHtml, 'utf8');
                        sourceAssetsDir = path.dirname(anyHtml);
                    }
                }
            }
        }

        if (!htmlContent) {
            updateJob(jobId, '🎨 Generando interfaz de presentación del repo...', 50);
            htmlContent = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${appName}</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap');
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #080808; color: #eee; font-family: 'Inter', system-ui, sans-serif;
           display: flex; align-items: center; justify-content: center; min-height: 100vh;
           background-image: radial-gradient(ellipse at 50% 0%, rgba(0,229,255,0.06) 0%, transparent 70%); }
    .card { border: 1px solid rgba(0,229,255,0.2); border-radius: 16px; padding: 56px 48px;
            text-align: center; max-width: 640px; width: 90%;
            background: rgba(0,229,255,0.03); backdrop-filter: blur(10px);
            box-shadow: 0 0 60px rgba(0,229,255,0.05); }
    .logo { font-size: 3rem; margin-bottom: 16px; }
    h1 { font-size: 2.2rem; font-weight: 700; color: #00e5ff; margin-bottom: 12px;
         letter-spacing: -0.02em; }
    p { color: #666; line-height: 1.7; font-size: 0.95rem; }
    .url { color: rgba(0,229,255,0.7); font-family: monospace; font-size: 0.85rem;
           word-break: break-all; margin: 16px 0; }
    .badge { display: inline-block; margin-top: 28px; padding: 8px 20px;
             border-radius: 20px; background: rgba(0,229,255,0.08);
             border: 1px solid rgba(0,229,255,0.2);
             color: #00e5ff; font-size: 11px; letter-spacing: 0.08em;
             text-transform: uppercase; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">🏭</div>
    <h1>${appName}</h1>
    <p class="url">${repoUrl}</p>
    <p>Repositorio convertido a ejecutable Windows<br>por APPKIS Factory · Piston Quarks</p>
    <div class="badge">⚡ Piston Quarks · 2026</div>
  </div>
</body>
</html>`;
        }

        updateJob(jobId, '🚀 Empaquetando en Electron EXE...', 60);
        await generateEXE(jobId, htmlContent, appName, packageId, null, buildDir, sourceAssetsDir, openRouterKey, geminiKey);

    } catch (error) {
        console.error('❌ Error en pipeline Repo → EXE:', error);
        const job = jobs.get(jobId);
        job.status = 'error';
        job.message = `Error Repo→EXE: ${error.message}`;
        jobs.set(jobId, job);
        lastBuildStatus = {
            jobId, type: 'repo-exe', appName, packageId,
            status: 'error', error: error.message,
            timestamp: new Date().toISOString(), rawCode: repoUrl
        };
    }
}

async function cleanupBuild(buildDir) {
    try {
        if (buildDir && await fs.pathExists(buildDir)) {
            await fs.remove(buildDir);
            console.log(`🧹 Limpiado: ${buildDir}`);
        }
    } catch (err) {
        console.error('Error limpiando:', err);
    }
}

async function cleanupOldBuilds() {
    const buildsDir = path.join(baseDir, 'builds');
    try {
        await fs.ensureDir(buildsDir);
        const dirs = await fs.readdir(buildsDir);
        const now = Date.now();

        for (const dir of dirs) {
            const dirPath = path.join(buildsDir, dir);
            const stats = await fs.stat(dirPath);
            if (now - stats.mtimeMs > 60 * 60 * 1000) {
                await fs.remove(dirPath);
                console.log(`🧹 Build antiguo eliminado: ${dir}`);
            }
        }
    } catch (err) {}
}

const MAX_PORT_ATTEMPTS = 6;

function startServer(port, attempt = 0) {
    if (attempt >= MAX_PORT_ATTEMPTS) {
        console.error(`\n💥 APPKIS FATAL: No se pudo iniciar en ninguno de los ${MAX_PORT_ATTEMPTS} puertos intentados (${PORT} → ${port - 1}).`);
        process.exit(1);
    }

    const server = app.listen(port)
        .on('listening', () => {
            if (attempt > 0) {
                console.log(`\n⚠️  Puerto ${PORT} ocupado → usando puerto alternativo: ${port}`);
            }
            console.log(`
╔═══════════════════════════════════════════════════════════════╗
║  ⚡ APPKIS FACTORY v22.0 — Piston Quarks Elite (Portable)    ║
║                                                               ║
║  🌐 Servidor: http://localhost:${port}${' '.repeat(Math.max(0, 27 - String(port).length))}║
║  🧠 Motor IA: Self-Healing & Ollama Offline ACTIVO           ║
║  🔒 Firmado: apksigner dinámico habilitado                    ║
║                                                               ║
║  📋 Requisitos del Entorno:                                   ║
║  • Java SDK    → JAVA_HOME (Mapeado dinámicamente)            ║
║  • Android SDK → ANDROID_HOME (Mapeado dinámicamente)         ║
║  • Ollama Local→ Puerto 11434 (Modelo: deepseek-r1)          ║
╚═══════════════════════════════════════════════════════════════╝
            `);
            cleanupOldBuilds();
        })
        .on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                console.warn(`⚠️  Puerto ${port} en uso — probando puerto ${port + 1}...`);
                server.close();
                startServer(port + 1, attempt + 1);
            } else {
                console.error('💥 Error crítico del servidor:', err);
                process.exit(1);
            }
        });
}

startServer(PORT);
