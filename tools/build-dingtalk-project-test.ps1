# 将指定的已隔离样本、真实编辑器和模拟服务装入新的便携目录。
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Fixture,
    [Parameter(Mandatory)][string]$Output,
    [Parameter(Mandatory)][string]$CostReader,
    [string]$OpenSsl,
    [switch]$CompanyAcceptance,
    [string]$CertificateWork,
    [string]$DesktopExe
)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
$repo=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$fixtures=(Resolve-Path -LiteralPath $Fixture).Path
$reader=(Resolve-Path -LiteralPath $CostReader).Path
if(!$OpenSsl){
    $OpenSsl=(Get-Command openssl.exe -ErrorAction SilentlyContinue).Source
    if(!$OpenSsl){$OpenSsl=Join-Path (Split-Path -Parent (Split-Path -Parent (Get-Command git.exe).Source)) 'usr/bin/openssl.exe'}
}
$OpenSsl=(Resolve-Path -LiteralPath $OpenSsl).Path
$outputPath=[IO.Path]::GetFullPath($Output)
if(Test-Path -LiteralPath $outputPath){throw '输出目录已存在，请选择新目录'}
$saved=@{}
foreach($name in 'DIYTOOLS_COST_READER_PATH','TAURI_CONFIG','CARGO_PROFILE_RELEASE_LTO','CARGO_PROFILE_RELEASE_CODEGEN_UNITS'){
    $saved[$name]=[Environment]::GetEnvironmentVariable($name)
}
Push-Location -LiteralPath $repo
try{
    $env:DIYTOOLS_COST_READER_PATH=$reader
    $mode=if($CompanyAcceptance){'company-workbench-acceptance'}else{'dingtalk-project-test'}
    $env:TAURI_CONFIG=Get-Content -LiteralPath "apps/desktop/src-tauri/tauri.$mode.conf.json" -Raw
    $env:CARGO_PROFILE_RELEASE_LTO='false'
    $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS='16'
    if(!$DesktopExe){
        pnpm build:web
        cargo build --offline --locked --release --jobs 1 --manifest-path apps/desktop/src-tauri/Cargo.toml --bin desktop --features "custom-protocol,$mode"
    }
    $engine=Join-Path $outputPath '验收服务'
    $api=Join-Path $engine 'services/nas-api'
    $fixtureOutput=Join-Path $engine 'fixture'
    New-Item -ItemType Directory -Path $api,$fixtureOutput,(Join-Path $engine 'apps/desktop/public') | Out-Null
    $exe=Join-Path $outputPath $(if($CompanyAcceptance){'DIY配置工作台-完整测试版.exe'}else{'DIY配置工作台-钉钉测试版.exe'})
    $cargoDirectory=if($env:CARGO_TARGET_DIR){$env:CARGO_TARGET_DIR}else{Join-Path $repo 'apps/desktop/src-tauri/target'}
    $sourceExe=if($DesktopExe){(Resolve-Path -LiteralPath $DesktopExe).Path}else{Join-Path $cargoDirectory 'release/desktop.exe'}
    Copy-Item -LiteralPath $sourceExe -Destination $exe
    Copy-Item -LiteralPath (Get-Command node.exe).Source -Destination (Join-Path $engine 'node.exe')
    Copy-Item -LiteralPath 'services/nas-api/src','services/nas-api/sql','services/nas-api/package.json','services/nas-api/package-lock.json' -Recurse -Destination $api
    $apiTools=Join-Path $api 'tools'
    New-Item -ItemType Directory -Path $apiTools | Out-Null
    foreach($name in 'dingtalk-project-acceptance.mjs','cq360-approved-local.mjs','cq360-test-contract.mjs','cq360-company-preview.mjs','cq360-company-sync.mjs','cq360-sku-detail.mjs','cq360-upgrade-plans.mjs','cq360-inventory-test.mjs','shared-sources-acceptance.mjs','install-shared-sources.mjs','real-samples-acceptance.mjs'){
        Copy-Item -LiteralPath "services/nas-api/tools/$name" -Destination $apiTools
    }
    Copy-Item -LiteralPath 'apps/desktop/public/workbench' -Recurse -Destination (Join-Path $engine 'apps/desktop/public')
    npm ci --prefix $api --offline --include=dev --no-audit --no-fund --ignore-scripts
    foreach($name in 'intel-fixture.sql','gigabyte/02-gigabyte-import.sql','jonsbo/02-jonsbo-import.sql','access/04-install-three-operations-private.sql','real-samples.json'){
        $source=Join-Path $fixtures $name
        if($name -eq 'real-samples.json' -and ($CompanyAcceptance -or !(Test-Path -LiteralPath $source))){continue}
        $dest=Join-Path $fixtureOutput $name
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
        Copy-Item -LiteralPath $source -Destination $dest
    }
    # 乔思伯抽样链接原无 SKU。只在新版包内补一组等长合成编号，保留另一组缺号供反测。
    $sampleCopy=Join-Path $fixtureOutput 'real-samples.json'
    if($CompanyAcceptance){
        # 原批准样本与成本表只在既有本人机器自动读回，不复制到新的试用包。
    }elseif(Test-Path -LiteralPath $sampleCopy){
        $sample=Get-Content -LiteralPath $sampleCopy -Raw | ConvertFrom-Json -AsHashtable
        $candidate=$sample.shops.jonsbo.configurations | Group-Object -Property { $_.productId } |
            Where-Object { @($_.Group | Where-Object { $_.skuId }).Count -eq 0 } | Select-Object -First 1
        if($candidate){
            for($index=0;$index -lt $candidate.Count;$index++){
                if(!$candidate.Group[$index].spu){$candidate.Group[$index].spu='99000000000000093001'}
                $candidate.Group[$index].skuId='99000000000000094'+($index+1).ToString('D3')
            }
            $sample | ConvertTo-Json -Depth 100 -Compress | Set-Content -LiteralPath $sampleCopy -Encoding utf8NoBOM
        }
    }
    # 只为本包创建回环 TLS 证书。CA 私钥和签发过程文件不进入交付目录。
    $certWork=if($CertificateWork){[IO.Path]::GetFullPath($CertificateWork)}else{
        Join-Path (Split-Path -Parent $outputPath) ('loopback-certificate-'+[guid]::NewGuid().ToString('N'))
    }
    New-Item -ItemType Directory -Path $certWork | Out-Null
    $rootKey=Join-Path $certWork 'ca.key'
    $csr=Join-Path $certWork 'server.csr'
    $ext=Join-Path $certWork 'server.cnf'
    Set-Content -LiteralPath $ext -Encoding ascii -Value @('basicConstraints=critical,CA:FALSE','keyUsage=critical,digitalSignature,keyEncipherment','extendedKeyUsage=serverAuth','subjectAltName=IP:127.0.0.1')
    $ca=Join-Path $fixtureOutput 'test-ca.pem'
    $key=Join-Path $fixtureOutput 'test-key.pem'
    $leaf=Join-Path $fixtureOutput 'test-cert.pem'
    & $OpenSsl req -x509 -newkey 'rsa:2048' -nodes -days 370 -subj '/CN=DIY Workbench Loopback Test CA' -keyout $rootKey -out $ca 2>$null
    & $OpenSsl req -new -newkey 'rsa:2048' -nodes -subj '/CN=127.0.0.1' -keyout $key -out $csr 2>$null
    & $OpenSsl x509 -req -in $csr -CA $ca -CAkey $rootKey -CAcreateserial -CAserial (Join-Path $certWork 'ca.srl') -extfile $ext -days 365 -out $leaf
    & $OpenSsl verify -CAfile $ca -verify_ip '127.0.0.1' $leaf
    foreach($shop in 'intel','gigabyte','jonsbo'){
        if($CompanyAcceptance){continue}
        $assets=Join-Path $fixtures "$shop-source/assets"
        if(!(Test-Path -LiteralPath $assets)){continue}
        $dest=Join-Path $fixtureOutput "$shop-source/assets"
        New-Item -ItemType Directory -Path $dest | Out-Null
        Get-ChildItem -LiteralPath $assets -File | Where-Object Name -Match '^[a-f0-9]{64}$' | Copy-Item -Destination $dest
    }
    Get-FileHash -LiteralPath $exe
}finally{
    Pop-Location
    foreach($name in $saved.Keys){[Environment]::SetEnvironmentVariable($name,$saved[$name])}
}
