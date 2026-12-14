# Pacotes do Trail 1.4.10

- `trail-chrome-1.4.10.zip`: pacote de publicação para Chrome Web Store e Edge Add-ons. O `manifest.json` fica na raiz e mapas de código não são incluídos.
- `trail-extensao-1.4.10.zip`: cópia da pasta `trail-extensao/` para instalação manual em modo de desenvolvedor. Inclui `build.txt`; não deve ser enviada às lojas.

Ambos contêm o mesmo runtime 1.4.10. A diferença é somente a forma de empacotamento e o `build.txt` da instalação manual.

A 1.4.10 é atualização da 1.4.9. O `manifest.json` é igual ao da 1.4.9 fora a versão e a tecla sugerida do atalho no Mac (`"mac": "Alt+Shift+T"`): a atualização não pede permissão nova. Os pacotes da 1.4.9 continuam nesta pasta. A 1.4.4 não deve ser publicada: para usuários sem admin ela deixava mensagens vermelhas de acesso na sessão (bateria do PDI, 24/10/2026).

## SHA-256

```text
ed7b384eee3b24bc9a623a90b0e9f393753028796fa8fc0fe8a110566978da32  trail-chrome-1.4.10.zip
b099d4ac05862f4264bef2e72366e1d9682968ca5bfea9092d9e2cacf354ec65  trail-extensao-1.4.10.zip
5bfc69f4200e68a8e21e83fda46964e28cb326a47bbca96e4115e6f57d596673  trail-chrome-1.4.9.zip
929d869611f5be11392149fbd2237b54e07d88e1073982dfccf984b95bc5e96a  trail-extensao-1.4.9.zip
```
