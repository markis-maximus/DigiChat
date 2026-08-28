<#
.SYNOPSIS
    Fills a running mock-mode DigiChat with fake chatters for crowd testing.

.DESCRIPTION
    Posts to the Development-only /api/dev/chat endpoint. Display names are
    drawn from a pool of deliberately varied lengths, because name width is
    what actually determines whether the overlay's labels collide -- the
    built-in /api/dev/chat/bulk endpoint names everyone "BulkViewerN", which
    are all the same width and make label crowding look better than it is.

    Refuses to run unless the server reports the dev chat endpoints as enabled,
    so it can never be pointed at a live session.

    Follow docs/runbooks/MOCK-OPERATION.md for starting and shutting the server
    down. This script only drives an already-running mock instance.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Add-MockChatters.ps1 -Count 7 -StartSession
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Add-MockChatters.ps1 -Count 30
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 200)]
    [int]$Count = 7,

    [string]$BaseUrl = 'http://localhost:5170',

    # Start a fresh overlay session first, retiring whichever one is already
    # running. Without this, chatters join the session that is already open
    # (or none at all, and nothing appears).
    [switch]$StartSession
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Every endpoint below is composed by interpolating $BaseUrl, so anything that
# is not a bare HTTP server root silently produces a URL that does not route.
# Kestrel 404s it, or the request never forms at all, and Assert-MockMode then
# reports a perfectly healthy server as unreachable.
#
# Validate the PARSED uri, then keep the parsed form. Two earlier attempts at
# this checked [Uri] and went on interpolating the ORIGINAL string, so anything
# [Uri] parses leniently -- surrounding whitespace, a query, a fragment -- passed
# the check and broke immediately afterwards. Composing from the canonical
# authority is what actually closes the class, rather than another special case.
$BaseUrl = $BaseUrl.Trim().TrimEnd('/')

# Checked before [Uri], because [Uri] reads a bare word before a colon as a
# SCHEME: 'localhost:5170' parses as scheme 'localhost' with path '5170', and
# would otherwise be refused for having a page path it does not have.
if ($BaseUrl -notmatch '^https?://') {
    throw ("-BaseUrl must be an absolute http:// or https:// URL, for example " +
           "http://localhost:5170. Got '$BaseUrl'.")
}
try {
    $baseUri = [Uri]$BaseUrl
} catch {
    throw "-BaseUrl is not a valid URL: '$BaseUrl'."
}
if (-not $baseUri.IsAbsoluteUri) {
    throw ("-BaseUrl must be an absolute http:// or https:// URL, for example " +
           "http://localhost:5170. Got '$BaseUrl'.")
}
if ($baseUri.AbsolutePath -ne '/' -or $baseUri.Query -or $baseUri.Fragment) {
    throw ("-BaseUrl must be the bare server root, with no path, query or " +
           "fragment. Got '$BaseUrl'. CLAUDE.md documents the admin and overlay " +
           "URLs with paths, so those are easy to paste here by mistake; pass " +
           "just the scheme, host and port, for example http://localhost:5170.")
}
# From here on the canonical authority is the only thing composed against.
$BaseUrl = $baseUri.GetLeftPart([UriPartial]::Authority)

# Short, middle and very long handles in roughly the proportions a real chat
# has. The long ones are the interesting case: they are what overlaps first.
$pool = @(
    'Ky', 'Bo', 'Tk', 'Jinx', 'Nova', 'Pip', 'Rook', 'Zed',
    'Nightowl', 'BitCrush', 'SaltLamp', 'MothToFlame', 'QuietRiot',
    'ThunderPawsUwU', 'MoonlitSerenade', 'CaffeineDependent',
    'xX_DragonSlayer_Xx', 'NotAVeryShortNameAtAll', 'SirYapsALot_TTV'
)

function Assert-MockMode {
    try {
        $features = Invoke-RestMethod -Uri "$BaseUrl/api/config/features" -Method Get
    } catch {
        throw "Could not reach $BaseUrl. Start mock mode first (docs/runbooks/MOCK-OPERATION.md)."
    }
    if (-not $features.devChat) {
        throw "$BaseUrl does not have the dev chat endpoints enabled. This is not a mock-mode server; refusing to post."
    }
}

Assert-MockMode

# A chatter can be Admitted and still never appear. While a generation is dead
# every arrival is held for the next reincarnation, and once the lineage pool is
# exhausted later arrivals wait for art. Both render nothing. Reporting those as
# a successful crowd test is worse than reporting nothing, because the operator
# then goes hunting the overlay for a bug that is not there.
$overlay = Invoke-RestMethod -Uri "$BaseUrl/api/overlay/state" -Method Get
if ($overlay.isDead) {
    throw ("The current generation is dead, so every chatter posted now would be " +
           "held for the next reincarnation and nothing would appear on screen. " +
           "Reincarnate first, then re-run this.")
}


if ($StartSession) {
    $started = Invoke-RestMethod -Uri "$BaseUrl/api/admin/session/start" -Method Post
    # A refused start comes back as HTTP 200 with success:false -- most often
    # because a transition's visual window is still open. Warning and carrying
    # on would admit the chatters into the session that is already running,
    # quietly producing a contaminated scenario that looks like it worked.
    if (-not $started.success) {
        throw ("Session start refused: $($started.message) " +
               'Nothing was posted. Wait for the transition to finish and run this again.')
    }
    Write-Host $started.message
}

for ($i = 0; $i -lt $Count; $i++) {
    # Cycle the pool, then suffix so a big -Count still gets unique logins.
    $name = $pool[$i % $pool.Count]
    if ($i -ge $pool.Count) { $name = "$name$([math]::Floor($i / $pool.Count) + 1)" }
    $login = $name.ToLowerInvariant() -replace '[^a-z0-9_]', ''

    $body = @{ login = $login; displayName = $name } | ConvertTo-Json -Compress
    $result = Invoke-RestMethod -Uri "$BaseUrl/api/dev/chat" -Method Post `
        -ContentType 'application/json' -Body $body
    $note = ''
    if ($result.outcomeName -eq 'Admitted' -and $null -ne $result.participant) {
        if ($result.participant.heldForReincarnation) {
            $note = '(held for reincarnation - NOT on screen)'
        } elseif ($result.participant.awaitingLineage) {
            $note = '(awaiting a lineage - no art, NOT on screen)'
        }
    }
    Write-Host ("  {0,-24} {1} {2}" -f $name, $result.outcomeName, $note)
}

Write-Host ""
# Report the crowd from the authoritative overlay state, not by tallying the
# per-request outcomes. An AlreadyParticipant response carries no participant
# object at all, so a returning viewer's render status cannot be read from it —
# counting those as "on screen" reported 35 rendered when 30 were.
$final = Invoke-RestMethod -Uri "$BaseUrl/api/overlay/state" -Method Get
$rendered = @($final.participants |
    Where-Object { -not $_.awaitingLineage -and -not $_.heldForReincarnation }).Count
$noLineage = @($final.participants | Where-Object { $_.awaitingLineage }).Count
$heldBack = @($final.participants | Where-Object { $_.heldForReincarnation }).Count

Write-Host "$rendered Digimon on screen. Overlay: $BaseUrl/overlay/"
if ($noLineage -gt 0 -or $heldBack -gt 0) {
    Write-Host ""
    Write-Host "In the session but NOT rendered: $noLineage awaiting a lineage, $heldBack held for reincarnation."
    if ($noLineage -gt 0) {
        Write-Host "A generation renders at most one Digimon per lineage, so the pool is exhausted."
    }
}
