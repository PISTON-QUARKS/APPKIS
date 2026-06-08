# AppKis Factory: Compilador Portable y Resiliente (Piston Quarks)

Este repositorio contiene la versión portable, desacoplada y orientada a la ciberdefensa de **AppKis Factory** — la suite de empaquetado y compilación de APKs y EXEs de Piston Quarks, adaptada para cumplir con los estándares de auditoría estricta de agencias bálticas e instalaciones de defensa de la OTAN.

---

## 🌟 Características Clave

1. **Portabilidad Absoluta:** Resoluciones dinámicas de rutas para el Android SDK y Java JDK, eliminando rutas locales quemadas para garantizar ejecuciones fluidas en servidores de CI/CD o máquinas de reclutadores externos.
2. **Motor de Autocuración Offline (Ollama):** Integración local con Ollama (`localhost:11434`) utilizando el modelo `deepseek-r1` para analizar logs de errores de Gradle y auto-reparar el código fuente sin realizar peticiones externas.
3. **Firmado de APK Dinámico:** Flujo de empaquetado configurable en modo `release` mediante el uso parametrizado de `apksigner` y almacén de claves (Keystores).
4. **Arquitectura Hexagonal (Puertos del Dominio):**
   * [kame-telemetry.port.ts](file:///C:/Users/USER/Downloads/app%20pisto%20quarks/Appikis%20para%20github/src/domain/ports/kame-telemetry.port.ts): Puerto para ingesta inercial y alertas de proximidad (Módulo KAME).
   * [music-stream.port.ts](file:///C:/Users/USER/Downloads/app%20pisto%20quarks/Appikis%20para%20github/src/domain/ports/music-stream.port.ts): Puerto para reproducción de audio local y purgado de dependencias en la nube (Pistón Music).

---

## 📋 Requisitos del Sistema

* **Node.js:** Versión 18 o superior.
* **Java Development Kit (JDK):** JDK 17 o superior.
* **Android SDK:** Con herramientas de construcción (Build-Tools) instaladas.
* **Ollama (Opcional para modo offline):** Levantado localmente con el modelo `deepseek-r1`.

---

## 🛠️ Instalación y Arranque

1. Clona este repositorio:
   ```bash
   git clone <repo_url>
   cd "Appikis para github"
   ```
2. Instala las dependencias:
   ```bash
   npm install
   ```
3. Copia el archivo de plantilla de variables de entorno y configúralo:
   ```bash
   cp .env.example .env
   ```
4. Inicia el servidor:
   ```bash
   node server.js
   ```
   El servidor es resiliente y buscará puertos libres alternativos a partir del puerto configurado por defecto (Puerto `3005`).

---

## 🔒 Auditoría de Seguridad e Integración Continua (CI/CD)

El pipeline de CI/CD definido en [.github/workflows/audit-security.yml](file:///C:/Users/USER/Downloads/app%20pisto%20quarks/Appikis%20para%20github/.github/workflows/audit-security.yml) automatiza las siguientes auditorías de seguridad en cada commit o pull request:

* **Sintaxis Estricta:** Ejecución de ESLint para asegurar estándares de código limpios.
* **Secret Scanner (SAST):** Detección automatizada de claves expuestas en código del frontend y del servidor.
* **Pruebas de Inyección de Fallas:** Validación estocástica simulando fallas críticas de sensores inerciales y verificando que la cobertura de código alcance o supere el **85%**.
