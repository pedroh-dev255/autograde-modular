# autograde-modular

## Executar

Instale as dependências do backend uma vez e inicie os dois serviços:

```sh
npm --prefix backend install
sh start.sh
```

Abra `http://localhost:4173`. Crie uma conta ou entre com e-mail e senha; as senhas são armazenadas com hash e as sessões ficam no MySQL. A interface usa a API em `http://localhost:3000`.

As credenciais MySQL são lidas de `backend/.env` usando `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` e `DB_PASS`. As tabelas de contas, sessões e provas são criadas ou migradas automaticamente sem remover provas existentes. O backend confia em um proxy reverso (`TRUST_PROXY_HOPS=1`) para identificar corretamente os clientes e limitar tentativas de login; ajuste esse número à quantidade exata de proxies confiáveis na implantação e não use confiança irrestrita. Chamadas feitas por um proxy sob a mesma origem da interface não precisam de configuração CORS; para um frontend servido em outra origem, configure `FRONTEND_ORIGINS` em `backend/.env` com as origens permitidas separadas por vírgula. Em produção, use HTTPS para cookies de sessão e acesso à câmera. Para usar a câmera em outro dispositivo, o navegador exige um contexto seguro.

## Gerar e corrigir

1. Defina o nome da avaliação, o número de questões e as alternativas.
2. Selecione a resposta correta e informe o valor em pontos de cada questão.
3. Salve a prova e o gabarito no banco de dados. Só então será possível baixar o cartão compacto em PNG.
4. O cartão contém os números das questões, letras das alternativas, bolhas, QR identificador e quatro guias circulares codificadas nos cantos. Imprima-o sem redimensionar e preencha as respostas.
5. Ao ler o cartão, o sistema consulta a prova pelo ID do QR, busca o gabarito no backend e mostra a nota ponderada em um popup.
6. Veja também as respostas detalhadas e exporte o resumo da correção em CSV.

Cada conta possui uma biblioteca privada. Só o usuário que criou uma prova pode consultar, reabrir ou excluir seu gabarito; o ID do cartão não dá acesso sem uma sessão autenticada.

Na correção, o navegador envia o arquivo original como `multipart/form-data`; a câmera é capturada como JPEG Blob, sem converter a foto para base64. O backend procura o QR em recortes que expandem do centro para fora, usa guias circulares com códigos redundantes (tolerantes a um ou dois pontos falhos) para encontrar os cantos e retifica fotos giradas ou inclinadas antes de ler as bolhas com OpenCV.js. A binarização adaptativa compensa iluminação desigual e sombras suaves. A imagem fica apenas na memória durante a requisição, com limite de 8 MB, e não é salva em disco nem no banco. O backend persiste somente contas, provas, gabaritos e sessões no MySQL. A primeira leitura requer conexão à internet para carregar o gerador de QR usado ao criar cartões.

Para testar decodificação do QR, alinhamento e leitura de bolhas no servidor, execute `npm --prefix backend test`.