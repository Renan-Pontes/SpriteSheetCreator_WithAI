# 🎮 SpriteSheet Creator com IA

Gerador de **spritesheets de personagens com IA rodando 100% localmente**. Você envia uma imagem base do seu personagem, escolhe uma animação (andar, correr, atacar, pular…) e o app gera os frames mantendo a consistência visual do personagem — sem APIs pagas, sem nuvem, sem enviar sua arte para lugar nenhum.

![status](https://img.shields.io/badge/status-em%20desenvolvimento-yellow) ![python](https://img.shields.io/badge/python-3.10%2B-blue) ![license](https://img.shields.io/badge/license-MIT-green)

## ✨ Funcionalidades

- **Imagem → Spritesheet**: envie uma arte do personagem e gere ciclos de animação completos.
- **Animações prontas**: parado (idle), andar, correr, ataque corpo a corpo, ataque à distância/magia, pulo, dano e morte.
- **Consistência de personagem**: o estilo e a identidade da imagem base são preservados frame a frame (IP-Adapter + seed fixa + ControlNet de pose).
- **100% local e gratuito**: usa modelos abertos do Hugging Face (Stable Diffusion 1.5, ControlNet OpenPose, IP-Adapter, LCM-LoRA).
- **Sprites "rigáveis"**: além do spritesheet, exporta um **rig** — esqueleto em JSON + partes do corpo recortadas em PNG — para você criar suas próprias animações em qualquer engine.
- **Interface web** em português, com preview animado, visualizador de rig e galeria de projetos.
- **Salva tudo em pastas** organizadas dentro de `output/`.
- **Modo leve (mock)**: sem GPU ou sem os modelos instalados, o app funciona em modo de demonstração para testar todo o fluxo.

## 🧠 Como funciona

```
imagem base ──► IP-Adapter (estilo/identidade)
                     │
poses da animação ──► ControlNet OpenPose (pose de cada frame)
                     │
              Stable Diffusion 1.5 + LCM-LoRA (geração rápida)
                     │
        frames ──► remoção de fundo ──► spritesheet + rig
```

1. O app possui uma **biblioteca de poses procedurais** (esqueletos OpenPose) para cada animação.
2. Para cada frame, o **ControlNet OpenPose** força a pose correta e o **IP-Adapter** injeta a identidade visual da sua imagem base.
3. A mesma **seed** é usada em todos os frames para maximizar a consistência.
4. Os frames são compostos em um spritesheet e, opcionalmente, o frame de referência é fatiado em partes (cabeça, tronco, braços, pernas) com um **esqueleto JSON** para animação por rig.

## 📋 Requisitos

- **Python 3.10+** (testado com 3.11)
- Windows, Linux ou macOS
- **Modo IA**: GPU NVIDIA com 6 GB+ de VRAM recomendada (funciona em CPU, porém lento) e ~8 GB de disco para os modelos
- **Modo leve (mock)**: qualquer máquina, sem GPU

## 🚀 Instalação e uso

### Modo rápido (Windows)

```bat
run.bat
```

Cria o ambiente virtual, instala as dependências básicas e abre o servidor em `http://localhost:8420`. Sem os pacotes de IA instalados, o app roda em **modo leve** (frames de demonstração).

### Habilitar a geração com IA

```bat
install_ai.bat
```

Instala PyTorch, diffusers e demais dependências. Na primeira vez, use o botão **"Baixar modelos de IA"** na interface para baixar os modelos (~7 GB, uma única vez). Depois disso, tudo funciona offline.

### Manualmente (qualquer sistema)

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate | Linux/macOS: source .venv/bin/activate
pip install -r requirements-core.txt   # interface + modo leve
pip install -r requirements.txt        # (opcional) modo IA completo
python -m backend.main
```

## 🤖 Modelos utilizados (gratuitos e abertos)

| Modelo | Função | Fonte |
|---|---|---|
| Stable Diffusion 1.5 | Geração de imagem | `stable-diffusion-v1-5/stable-diffusion-v1-5` |
| ControlNet OpenPose | Controle de pose por frame | `lllyasviel/control_v11p_sd15_openpose` |
| IP-Adapter | Consistência de estilo/identidade | `h94/IP-Adapter` |
| LCM-LoRA | Geração rápida (8 passos) | `latent-consistency/lcm-lora-sdv1-5` |
| u2net (rembg) | Remoção de fundo | instalado com `rembg` |

Os modelos são baixados para a pasta `models/` do projeto e ficam em cache.

## 📁 Estrutura de saída

Cada geração cria uma pasta em `output/`:

```
output/goblin-walk-20260709-153000/
├── base.png            # imagem base enviada
├── spritesheet.png     # spritesheet final
├── metadata.json       # parâmetros da geração
├── frames/
│   ├── frame_00.png
│   └── ...
└── rig/                # (se "gerar rig" estiver marcado)
    ├── skeleton.json   # esqueleto: ossos, hierarquia, pivôs
    └── parts/          # partes do corpo recortadas
        ├── head.png
        └── ...
```

## 🦴 Formato do rig

O `skeleton.json` descreve ossos com hierarquia (tronco → braço → antebraço…), posição, ângulo de repouso e comprimento em pixels, mais a lista de partes com imagem, pivô e ordem de desenho (z). É um formato simples e documentado em [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), fácil de importar em Godot, Unity ou qualquer engine. A própria interface tem um **visualizador de rig** para girar cada osso e testar poses.

## 🗂️ Estrutura do projeto

```
backend/     # servidor FastAPI + pipeline de geração
frontend/    # interface web (HTML/CSS/JS puro, sem build)
docs/        # arquitetura e contratos internos
output/      # resultados gerados (ignorado no git)
models/      # cache dos modelos de IA (ignorado no git)
```

## 💡 Dicas para melhores resultados

- Use uma imagem base com o personagem de **corpo inteiro**, centralizado e com fundo simples.
- Personagens de perfil ou em 3/4 combinam melhor com as poses de visão lateral.
- Ajuste o campo "descrição extra" com o estilo desejado (ex.: `pixel art, 16-bit, fundo branco`).
- Se o resultado variar demais entre frames, gere novamente com outra seed.

## 📄 Licença

[MIT](LICENSE) © Renan Pontes
