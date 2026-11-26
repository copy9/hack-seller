# Hack Seller

Vendedor digital de consórcio: funil de leads, WhatsApp com IA (Gemini), voz Thalita (Microsoft), ligações, simulador, cadências e leads do Google Forms.

## Rodar
- Site estático (só a tela): publique o `index.html` da raiz.
- No computador: `Iniciar.bat` (Windows) ou `npm start`. Abre em http://localhost:3300
- Online (Hostinger, Node.js): comando de start `npm start`. Sem dependências além do Node 18+.

## Variáveis de ambiente (servidor online)
| Variável | Para quê |
|---|---|
| `PORT` | Porta definida pela hospedagem |
| `SETUP_CODE` | Código exigido para criar o primeiro administrador |
| `GEMINI_API_KEY` | Chave do Gemini (opcional: também pode ser colada na plataforma) |
| `DATA_DIR` | Pasta dos dados (usuários, chaves, áudios). Padrão online: `~/hackseller-dados` |

Usuários, chaves e áudios ficam fora do repositório (ver `.gitignore`).
