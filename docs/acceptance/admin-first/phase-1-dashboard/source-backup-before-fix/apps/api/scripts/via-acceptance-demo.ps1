param([ValidateSet('Verify','Migrate','Seed','DryRun','Start','Commerce','Smoke','Content','Stop','Recreate')][string]$Action='Verify',[switch]$ConfirmDemoCleanup)
$ErrorActionPreference='Stop'
$root='C:\fpwt\via-acceptance-demo'
$db='via_acceptance_demo_2026'
$marker='via-acceptance-v1'
$pg='via-acceptance-demo-postgres'
$redis='via-acceptance-demo-redis'
$config=ConvertFrom-StringData ((Get-Content -LiteralPath (Join-Path $root '.env.demo.local') -Raw).Replace('\','\\'))
$uri=[Uri]$config.DATABASE_URL
if($config.VIA_DEMO_MARKER -cne $marker -or $uri.Scheme -ne 'postgresql' -or $uri.Host -ne '127.0.0.1' -or $uri.Port -ne 55442 -or $uri.AbsolutePath -cne "/$db" -or $uri.Query -or $uri.Fragment -or $uri.UserInfo -notmatch '^via_demo:[0-9a-f]{64}$' -or $config.REDIS_URL -cne 'redis://127.0.0.1:56389/1'){
  throw 'DEMO endpoints and marker do not match the isolated environment.'
}
foreach($key in @('SMS_PROVIDER','NOTIFICATION_PROVIDER','SENTRY_DSN')){
  if(!$config.ContainsKey($key) -or $config[$key]){throw "$key must be empty in DEMO."}
}
if((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'DEMO root may not be a junction or symlink.'}
$dirs=@{UPLOADS_DIR='uploads';PLATFORM_MEDIA_DIR='platform-media';REVIEW_MEDIA_DIR='review-media';IMPORT_STAGING_DIR='import-staging'}
foreach($key in $dirs.Keys){
  $expected=Join-Path $root $dirs[$key]
  if($config[$key] -cne $expected -or ((Get-Item -LiteralPath $expected).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw "$key must use its dedicated directory."}
}
function Read-DockerValue([string[]]$Arguments){
  $output=& docker @Arguments
  if($LASTEXITCODE){throw 'Could not verify DEMO container.'}
  return $output
}
if((Read-DockerValue @('port',$pg,'5432/tcp')) -cne '127.0.0.1:55442' -or (Read-DockerValue @('port',$redis,'6379/tcp')) -cne '127.0.0.1:56389'){throw 'Container port bindings do not match DEMO.'}
foreach($container in @($pg,$redis)){
  $labels=(Read-DockerValue @('inspect','-f','{{json .Config.Labels}}',$container)) | ConvertFrom-Json
  if($labels.'via.scope' -cne 'acceptance-demo'){throw 'A container is missing the DEMO label.'}
}
if((Read-DockerValue @('exec',$redis,'redis-cli','-n','1','GET','via:acceptance:marker')) -cne $marker){throw 'DEMO Redis marker not found.'}
$sql="SELECT current_database(), current_user, shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database();"
if((Read-DockerValue @('exec',$pg,'psql','-U','via_demo','-d',$db,'-Atqc',$sql)) -cne "$db|via_demo|$marker"){throw 'DEMO database identity or marker does not match.'}
Write-Output 'Verified isolated PostgreSQL, Redis index 1, and media paths.'
if($Action -eq 'DryRun'){ Write-Output 'Plan: base accounts, merchants and stock; bundled media links; marketplace scenarios; Women/Men/Kids catalogue. No database writes.' }
if($Action -eq 'Migrate'){
  $api=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
  $before=@{}
  foreach($key in $config.Keys){
    $before[$key]=[Environment]::GetEnvironmentVariable($key,'Process')
    [Environment]::SetEnvironmentVariable($key,$config[$key],'Process')
  }
  Push-Location -LiteralPath $api
  try{
    & node ../../node_modules/prisma/build/index.js migrate deploy --config prisma7.config.ts
    if($LASTEXITCODE){throw 'DEMO migration failed.'}
  } finally {
    Pop-Location
    foreach($key in $before.Keys){[Environment]::SetEnvironmentVariable($key,$before[$key],'Process')}
  }
}


if($Action -in 'Seed','Commerce'){
  $api=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
  $runner=(Resolve-Path -LiteralPath (Join-Path $api '../../node_modules/ts-node/dist/bin.js')).Path
  $before=@{}
  $config.TS_NODE_PROJECT=Join-Path $api 'tsconfig.json'
  foreach($key in $config.Keys){
    $before[$key]=[Environment]::GetEnvironmentVariable($key,'Process')
    [Environment]::SetEnvironmentVariable($key,$config[$key],'Process')
  }
  $privateDocs=Join-Path $root 'docs'
  if(!(Test-Path -LiteralPath $privateDocs)){New-Item -ItemType Directory -Path $privateDocs | Out-Null}
  if((Get-Item -LiteralPath $privateDocs).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'DEMO account roster directory may not be a junction or symlink.'}
  Push-Location -LiteralPath $root
  try{
    $stages=@('seed-demo.ts','seed-demo-assets.ts','seed-scenarios.ts','seed-women-catalog.ts','seed-via-acceptance-commerce.ts')
    if($Action -eq 'Commerce'){$stages=@('seed-via-acceptance-commerce.ts')}
    foreach($script in $stages){
      & $PSCommandPath Verify | Out-Null
      & node $runner --transpile-only (Join-Path $PSScriptRoot $script) *> $null
      if($LASTEXITCODE){throw "DEMO seed stage failed: $script. Output withheld to keep fixture credentials out of logs."}
      Write-Output "Completed DEMO seed stage: $script"
    }
  } finally {
    Pop-Location
    foreach($key in $before.Keys){[Environment]::SetEnvironmentVariable($key,$before[$key],'Process')}
  }
}

if($Action -eq 'Start'){
  $repo=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
  if(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -in 3212,3213){throw 'A DEMO application port is occupied.'}
  if($config.API_PORT -cne '3212' -or $config.NEXT_PUBLIC_API_URL -cne 'http://127.0.0.1:3212/api/v1' -or $config.API_PUBLIC_BASE_URL -cne 'http://127.0.0.1:3212' -or $config.UPLOADS_PUBLIC_BASE_URL -cne 'http://127.0.0.1:3212/uploads'){throw 'Unexpected DEMO application endpoint.'}
  $web=Join-Path $root 'web'
  $webSource=Join-Path $repo 'apps/web'
  if(!(Test-Path -LiteralPath $web)){New-Item -ItemType Directory -Path $web | Out-Null}
  if((Get-Item -LiteralPath $web).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'DEMO web directory may not be a symlink.'}
  foreach($dir in @('src','public')){
    $destination=Join-Path $web $dir
    if((Test-Path -LiteralPath $destination) -and ((Get-Item -LiteralPath $destination).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'DEMO web content may not be a symlink.'}
    & robocopy (Join-Path $webSource $dir) $destination /E /XJ /NJH /NJS /NFL /NDL /NP | Out-Null
    if($LASTEXITCODE -ge 8){throw "Could not copy DEMO web $dir."}
  }
  foreach($file in @('package.json','tsconfig.json','next-env.d.ts','next.config.ts')){
    Copy-Item -LiteralPath (Join-Path $webSource $file) -Destination (Join-Path $web $file)
  }
  $webConfig=Join-Path $web 'next.config.ts'
  $configText=[IO.File]::ReadAllText($webConfig).Replace('path.resolve(__dirname, "../../../..")','path.resolve(__dirname, "../..")')
  [IO.File]::WriteAllText($webConfig,$configText)
  $modules=Join-Path $web 'node_modules'
  if(!(Test-Path -LiteralPath $modules)){New-Item -ItemType Junction -Path $modules -Target (Join-Path $repo 'node_modules') | Out-Null}
  $before=@{}
  foreach($key in $config.Keys){
    $before[$key]=[Environment]::GetEnvironmentVariable($key,'Process')
    [Environment]::SetEnvironmentVariable($key,$config[$key],'Process')
  }
  try {
    $node=(Get-Command node.exe).Source
    $apiScript=Join-Path $repo 'apps/api/dist/src/main.js'
    if(!(Test-Path -LiteralPath $apiScript)){throw 'DEMO API needs current compiled application files.'}
    $apiProc=Start-Process -FilePath $node -ArgumentList @('"' + $apiScript + '"') -WorkingDirectory $root -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'logs/api.out.log') -RedirectStandardError (Join-Path $root 'logs/api.err.log')
    $next=Join-Path $modules 'next/dist/bin/next'
    $webProc=Start-Process -FilePath $node -ArgumentList @('"' + $next + '"','dev','--hostname','127.0.0.1','--port','3213') -WorkingDirectory $web -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'logs/web.out.log') -RedirectStandardError (Join-Path $root 'logs/web.err.log')
    @{api=$apiProc.Id;web=$webProc.Id} | ConvertTo-Json | Set-Content -Encoding ascii -LiteralPath (Join-Path $root 'processes.json')
    Write-Output 'Started separate DEMO application processes on 3212 and 3213.'
  } finally {foreach($key in $before.Keys){[Environment]::SetEnvironmentVariable($key,$before[$key],'Process')}}
}

if($Action -in 'Smoke','Content','Stop','Recreate'){
  if($config.API_PORT -cne '3212'){throw 'Unexpected DEMO API endpoint'}
  $apiPid=(Get-Content -Raw (Join-Path $root 'processes.json') | ConvertFrom-Json).api
  if(!(Get-NetTCPConnection -State Listen -LocalPort 3212 -OwningProcess $apiPid -ErrorAction SilentlyContinue)){throw 'The verified DEMO API is not listening'}
  $before=@{}
  foreach($key in $config.Keys){$before[$key]=[Environment]::GetEnvironmentVariable($key,'Process');[Environment]::SetEnvironmentVariable($key,$config[$key],'Process')}
  try{
    $argsForNode=@((Join-Path $PSScriptRoot 'via-acceptance-smoke.cjs'))
    if($Action -eq 'Content'){$argsForNode+='--content'}
    & node @argsForNode
    if($LASTEXITCODE){throw 'DEMO smoke check failed'}
  } finally {foreach($key in $before.Keys){[Environment]::SetEnvironmentVariable($key,$before[$key],'Process')}}
}

if($Action -eq 'Stop'){
  $repo=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
  $manifestPath=Join-Path $root 'processes.json'
  $manifest=Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
  foreach($entry in @(@{Id=[int]$manifest.web;Path=(Join-Path $root 'web/node_modules/next/dist/bin/next');Port=3213},@{Id=[int]$manifest.api;Path=(Join-Path $repo 'apps/api/dist/src/main.js');Port=3212})){
    if($entry.Id -le 0){throw 'Invalid DEMO process manifest'}
    $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$($entry.Id)"
    if(!$proc){continue}
    $expected=$entry.Path.Replace('/','\')
    $actual=$proc.CommandLine.Replace('/','\')
    if(!$actual.Contains($expected) -or ($entry.Port -eq 3213 -and !$actual.Contains('3213'))){throw 'Refusing to stop an unidentified process.'}
    & taskkill.exe /PID $entry.Id /T /F | Out-Null
    if($LASTEXITCODE){throw 'Could not stop DEMO process.'}
  }
  Write-Output 'DEMO web and API stopped; data retained.'
}
if($Action -eq 'Recreate'){
  if(!$ConfirmDemoCleanup){throw 'Recreate requires -ConfirmDemoCleanup after Stop.'}
  if(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -in 3212,3213){throw 'Stop the DEMO applications before cleanup.'}
  $sessions=Read-DockerValue @('exec',$pg,'psql','-U','via_demo','-d','postgres','-Atqc',"SELECT count(*) FROM pg_stat_activity WHERE datname='$db';")
  if($sessions -cne '0'){throw 'Dedicated DEMO database still has connected sessions.'}
  Read-DockerValue @('exec',$pg,'dropdb','-U','via_demo',$db) | Out-Null
  Read-DockerValue @('exec',$pg,'createdb','-U','via_demo',$db) | Out-Null
  Read-DockerValue @('exec',$pg,'psql','-U','via_demo','-d',$db,'-v','ON_ERROR_STOP=1','-qc',"COMMENT ON DATABASE via_acceptance_demo_2026 IS 'via-acceptance-v1';") | Out-Null
  Read-DockerValue @('exec',$redis,'redis-cli','-n','1','FLUSHDB') | Out-Null
  Read-DockerValue @('exec',$redis,'redis-cli','-n','1','SET','via:acceptance:marker',$marker,'NX') | Out-Null
  Write-Output 'Recreated the exact marked DEMO database and cleared only its Redis index. Run Migrate and Seed next.'
}
