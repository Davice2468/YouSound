# YouSound 1.3.4 für Windows

Eigenständiger Desktop-Client für YouTube Music mit lokaler Oberfläche, Bibliothek, Wiedergabewarteschlange und Songtexten.

Die Suche, Empfehlungen und Bibliothek verwenden die YouTube-Music-Schnittstelle über ytmusicapi 1.12.5. Diese Bibliothek nutzt die YouTube-Music-Webschnittstelle. Für die persönliche Bibliothek, den Kontoverlauf und die Playlist-Verwaltung ist eine gültige Anmeldung erforderlich.

## Windows-Installation

YouSound sucht beim Start und danach alle sechs Stunden nach neuen GitHub-Releases. Ein Hinweis bietet die Installation oder „Später“ an. Unter „Einstellungen → Updates“ kann die Suche auch manuell gestartet werden. Nach der Zustimmung lädt YouSound den Installer und überprüft dessen Größe und SHA-256-Prüfsumme gegen die Release-Daten, bevor es ihn öffnet.

Ein erneut gestarteter Installer erkennt die vorhandene Installation. Dort kannst du YouSound aktualisieren, zwischen Desktop-App und Browser-Dienst wählen oder die Deinstallation starten. Die vorherige Komponentenauswahl wird beim Update vorausgewählt.

Lade `YouSound-Setup.exe` aus den GitHub Releases und öffne das Setup. Wähle **Nur Desktop-App**, **Nur Browser-Dienst (YouSound Local)** oder **Desktop-App und Browser-Dienst**. Das Setup installiert YouSound für das aktuelle Windows-Konto und legt Startmenüeinträge an. Die Deinstallation erfolgt über Windows unter **Einstellungen → Apps → Installierte Apps**. Einstellungen und Offline-Bibliothek liegen getrennt vom Installationsverzeichnis.

Mit der Desktop-Option startet kein Browser-Dienst. Der Desktop-Player verwendet eine an das Anwendungsfenster gebundene Audioschnittstelle auf einem dynamischen lokalen Port. Der optionale Browser-Dienst läuft unter `http://127.0.0.1:8765/` und kann separat über das Startmenü gestartet werden. Sein Windows-Autostart ist im Setup optional.

Für einen eigenen Installer zuerst `build_exe.bat` ausführen und danach `YouSound.iss` mit Inno Setup 6 kompilieren. Das Ergebnis liegt unter `dist/YouSound-Setup.exe`.

## Start

Starte aus einem vorhandenen Windows-Build direkt `dist/YouSound.exe`. Die folgenden Schritte gelten für die Quellversion.

1. Öffne den YouSound-Projektordner. Empfohlen sind Windows 10 oder 11, Python 3.14 und die Microsoft Edge WebView2 Runtime.
2. Beim ersten Start `start.bat` ausführen. Es legt die Python-Umgebung an und installiert die benötigten Pakete.
3. Danach kannst du `main.pyw` direkt öffnen. YouSound startet maximiert und ohne separates Konsolenfenster.

`build_exe.bat` erstellt unter Windows **in einem Build** zwei ausführbare Programme (Desktop und Local):

- `dist\YouSound.exe` ist die normale Desktop-App mit nativer Windows-Titelleiste, Snap-Layouts und Maximieren per Doppelklick.
- `dist\YouSoundLocal.exe` startet den sparsamen lokalen Webdienst für die Nutzung unter `http://127.0.0.1:8765`. Er kann in den Einstellungen zum Windows-Autostart hinzugefügt werden und lädt den eigentlichen Musikdienst erst bei Benutzung. **Im eigenständigen Local-Modus erscheint ein YouSound-Symbol im Windows-Infobereich**. Per Rechtsklick lässt sich der Browser öffnen oder der lokale Dienst beenden.

**Build-Reparatur 1.2.1:** Der Builder benötigt keine doppelten PyInstaller-Durchläufe mehr. Er verwendet immer denselben Python-Interpreter für Installation und Build und zeigt Fehlermeldungen an. Ein detailliertes Protokoll steht unter `build\build.log` und für die Paketinstallation unter `build\pip-install.log`. Falls Windows-Sicherheitssoftware die einzelne EXE blockiert, kann `build_exe.bat --onedir` genutzt werden; die beiden Startprogramme liegen dann unter `dist\YouSound\` zusammen mit dem benötigten `_internal`-Ordner. Diesen Ordner beim Weitergeben unbedingt vollständig behalten.


**Build-Fix 1.2.2 – Windows-Zugriff verweigert (WinError 5):** Wenn YouSound oder der lokale Dienst noch laufen oder ein synchronisierter Ordner wie `G:\Meine Ablage` die bisherige `dist\YouSound.exe` blockiert, darf PyInstaller die bestehende EXE nicht direkt überschreiben. Der Builder erstellt deshalb die komplette neue Version zunächst unter dem lokalen Windows-Temp-Verzeichnis, prüft und signiert sie dort und veröffentlicht sie **erst anschließend** nach `dist`. Ist ein bestehender Programmname beim Kopieren/Ersetzen gesperrt, bricht der Build **nicht mehr ab**: Beide vollständig gebauten EXEs werden in `dist\YouSound-Release-<Datum-Uhrzeit>\` abgelegt; die Originalnamen `YouSound.exe` und `YouSoundLocal.exe` bleiben darin erhalten. Der genaue Startpfad steht am Ende der Konsolenausgabe und in `build\build.log`. Die bisherigen laufenden EXEs werden nicht gelöscht. Wenn die alte Version vollständig beendet ist, kann der nächste Build die üblichen `dist\YouSound.exe` und `dist\YouSoundLocal.exe` wieder regulär aktualisieren. Das gleiche Ausweichverhalten gilt für `--onedir`. Es werden keine zusätzlichen Python-Projekte erzeugt und die Benutzerdaten unter `%LOCALAPPDATA%\YouSound (bestehende Profile unter %LOCALAPPDATA%\AuroraMusic werden weiterverwendet)` bleiben unverändert.

**Wenn der Build abbricht:** `build\build.log` öffnen und die letzten Fehlermeldungen weitergeben. Wenn schon die Paketinstallation scheitert, die Konsolenmeldung angeben. Auf Windows muss Python für Windows x64 installiert sein; eine Windows-EXE kann nicht unter Linux oder macOS mit PyInstaller gebaut werden. Ein offizielles Code-Signing-Zertifikat ist optional, aber ohne dieses kann SmartScreen die EXE beim ersten Start beanstanden.

Beide Varianten verwenden dieselbe Anmeldung und dieselben Einstellungen unter `%LOCALAPPDATA%\YouSound (bestehende Profile unter %LOCALAPPDATA%\AuroraMusic werden weiterverwendet)`; die Programmdaten werden nicht dupliziert. Für die Desktop-App wird WebView2 benötigt.

## Google-Konto verbinden

1. In YouSound **Konto verbinden → Intern anmelden** wählen.
2. Im eigenen YouSound-Anmeldefenster bei YouTube Music auf **Anmelden** klicken und die Google-Anmeldung abschließen.
3. Sobald YouTube Music das Konto bestätigt, schließt YouSound das Fenster automatisch und lädt deine Playlists.

Für die automatische Verbindung genügt ein Google-Konto. Die Anmeldung läuft in einem separaten internen WebView2-Profil von YouSound. Der manuelle Sitzungsimport und der optionale OAuth-Weg mit eigener Desktop-Client-ID bleiben als Alternativen verfügbar.

Die gespeicherte Sitzung wird beim nächsten Start erneut geprüft. **Konto trennen** entfernt die lokale Anmeldung. Die Einstellungen und Sitzungsdateien liegen unter `%LOCALAPPDATA%\YouSound (bestehende Profile unter %LOCALAPPDATA%\AuroraMusic werden weiterverwendet)`. Die Datei `browser.json` gewährt Zugriff auf das verbundene Konto und gehört ausschließlich auf deinen Rechner.

## Neu in der Oberfläche

- Die untere Playerleiste ist kompakter. Das Dreipunktmenü rechts neben der Lautstärke enthält die **gleichen Aktionen wie das Rechtsklickmenü für den aktuellen Titel**, einschließlich „Zu Playlist hinzufügen“. Der alte Button im großen Player entfällt.
- Optional: **Einstellungen → Navigation und Player → Splitview-Pfeil**. Die komplette Playerleiste lässt sich weiterhin wie bisher anklicken, um die Splitview zu wechseln.
- Die Sidebar kann über das Symbol oben links oder in den Einstellungen ausgeblendet werden. **Plus** über den Playlists legt eine Playlist an. Profil, Einstellungen und Audio Studio liegen als getrennte runde Buttons oben rechts.
- Die Startseite besitzt unten **Mehr entdecken** mit Empfehlungen aus dem personalisierten Startseiteninhalt und passenden Radio-Titeln zum zuletzt gehörten Song, sofern verfügbar. **Musik entdecken** springt zu diesem Bereich.
- Cover-URLs der Google-Bildserver werden in passenden höheren Auflösungen angefordert. Sehr lange Titel erzeugen im großen Player keine zusätzliche Seiten-Scrollbar.

## Darstellung und Wiedergabe

- Unter **Einstellungen → Akzentfarbe** stehen feste Farben und **Bei jedem Start wechseln** zur Wahl. Der Zufallsmodus schließt die zuletzt verwendete Farbe beim nächsten Start aus.
- Der Sleep-Timer beendet die Wiedergabe nach der gewählten Zeit.
- Das eigene **Audio Studio** bietet einen 10-Band-Equalizer mit Presets, Normalisierung, Mono, Balance, Crossfade, lückenlose Wiedergabe, Wiedergabegeschwindigkeit, Tonhöhenkorrektur und die Auswahl des Audio-Ausgabegeräts.
- Die Warteschlange und Lautstärke werden lokal gespeichert und beim nächsten Start wiederhergestellt. Der lokale Auswahlverlauf erscheint in der Bibliothek; der separate YouTube-Music-Hörverlauf steht unter **Verlauf** in der Sidebar und wird aus dem verbundenen Konto geladen.
- Der Mini-Player bleibt auf Wunsch im Vordergrund. Globale Kürzel steuern Wiedergabe, Titelwechsel und Lautstärke auch außerhalb des App-Fensters.
- Playlists lassen sich durchsuchen, sortieren, als YouSound-Datei exportieren und wieder importieren. Am Ende einer Warteschlange können automatisch passende Vorschläge folgen.
- Optional stehen eine dezente Spektrumanzeige und Discord Rich Presence bereit. **Die ID-Eingabe wurde aus den Einstellungen entfernt.** Für eine funktionsfähige Veröffentlichung muss der Herausgeber zuvor eine registrierte Discord Application-ID fest in die Release-Konfiguration eintragen; ohne diese Registrierung ist die Integration deaktiviert. Diese Version enthält noch keine registrierte YouSound-ID.
- Playlists und die Startseite nutzen schwach getönte Flächen. Für fehlende oder nicht ladbare Cover zeigt YouSound ein neutrales Musikmotiv.
- Dialoge lassen sich per Schließen-Schaltfläche, Escape oder Klick außerhalb schließen. Der Fokus kehrt zum auslösenden Steuerelement zurück.
- Für Titel mit JavaScript-Prüfungen nutzt die Wiedergabe die Solver von `yt-dlp`. Installiere für diese Titel Deno 2 im Windows-PATH. [Deno installieren](https://docs.deno.com/runtime/getting_started/installation/)


## Änderungen in Version 1.2.0

- Der Scrubber liegt als durchgehende Leiste **über die gesamte Breite des Players**. Die Playerhöhe beträgt regulär 68 px (bei sehr schmalen Fenstern 62 px). Sidebar und Player schließen bündig ab; die Sidebar besitzt nun einen dezenten Akzentverlauf.
- Im Rechtsklickmenü und Dreipunktmenü des aktuellen Songs stehen **„Link kopieren“** (ohne Dialog, direkt in die Zwischenablage), **„Als Nächstes abspielen“**, Like/Dislike sowie Offline- und Dateispeicherung. „Als Nächstes“ wird sofort **sichtbar** hinter dem aktuellen Titel eingefügt und gespeichert; beim Titelwechsel hat diese Vormerkung auch bei aktivem Shuffle Vorrang. Die übrigen Titel bleiben vollständig lokal.
- Unter **Einstellungen → Oberflächenhelligkeit** können hellere oder dunklere Grundtöne innerhalb des gewählten Dark-/Light-Modus gewählt werden. Optional lassen sich transparente („translucent“) UI-Oberflächen aktivieren. Neben den bisherigen Pastellfarben gibt es kräftigere Akzentfarben.
- **Lokale Empfehlungsprioritäten** lassen sich optional aktivieren (standardmäßig aus). Im Player erscheinen fünf Stufen −2, −1, 0, +1, +2. Gespeichert werden sie ausschließlich lokal. Die bestehende Empfehlungsquelle bleibt erhalten; Prioritäten beeinflussen nur die Reihenfolge verfügbarer Song- und Künstlerempfehlungen. Nicht verfügbare Titel können so nicht erzwungen werden.
- **Gefällt mir / Gefällt mir nicht:** Die Buttons senden nach der Kontoanmeldung über `ytmusicapi` echte Like-/Dislike-Bewertungen an das verbundene YouTube-Music-Konto. Bereits gelikte Titel werden aus dem Konto abgefragt; Dislike-Status wird für neu bewertete Titel in der laufenden Sitzung angezeigt. Nach einem Neustart kann der Dislike-Status aus der API nicht vollständig rekonstruiert werden.
- Der Menüpunkt **Verlauf** links zeigt den Hörverlauf aus dem angemeldeten Konto. Nach etwa 20 Sekunden tatsächlicher Audiowiedergabe (bei kurzen Liedern früher) meldet YouSound den Titel an die kontobezogene YouTube-Music-Historie; dies ist optional deaktivierbar. Der interne Wiedergabestapel bleibt separat und wird **nie** an das Konto synchronisiert. Für diese Kontoaktionen nutzt YouSound die nicht offiziell dokumentierte Schnittstelle von `ytmusicapi`; sie kann sich durch Änderungen bei YouTube ändern.
- **Offline in YouSound speichern:** Für Inhalte, für die die erforderlichen Nutzungsrechte bzw. eine Downloaderlaubnis vorliegen, können Audiodateien in der lokalen Bibliothek abgelegt werden. **Als Audiodatei speichern** bietet zusätzlich einen Datei-Export an. In der Bibliothek werden gespeicherte Audiodateien verwaltet und entfernt. Die App weist vor dem ersten Download auf die Rechteklärung hin. YouTube erlaubt Downloads nicht grundsätzlich für jeden Song über Drittanbieter-Apps.
- Die Stream-Auflösung führt identische parallele Anfragen zusammen; eine frühere Preload-Phase und zwei zusätzliche alternative Formatretries sollen die Wartezeiten und Wiedergabefehler reduzieren. Einzelne YouTube-Titel können dennoch wegen Dienst- oder Netzwerkrestriktionen unspielbar bleiben.

**Discord-Konfiguration für Herausgeber:** Rich Presence benötigt eine tatsächlich registrierte Discord Application-ID. Die Software liest `AURORA_DISCORD_APPLICATION_ID` beim Programmstart. Falls diese Umgebungsvariable **beim Aufruf von `build_exe.bat`** gesetzt ist, verpackt der Builder die gültige Discord Application-ID automatisch über einen Runtime-Hook in beide EXEs. Für einen auslieferbaren Windows-Build muss die registrierte ID vom Herausgeber in der Build-/Releasekonfiguration hinterlegt werden; es gibt keine Eingabe mehr für Endanwender. Ohne registrierte ID ist der Schalter bewusst deaktiviert. Ein automatisches Umgehen dieser Discord-Anforderung ist nicht möglich.

**Hinweis zur Prüfung:** Die UI wurde mit simulierten Musik- und Kontodaten im Browser getestet. Kontosynchronisierung, echtes YouTube-Streaming, der Windows-Systemtray und der Datei-Speicherdialog müssen noch auf einem Windows-Rechner mit gültiger Anmeldung geprüft werden.

## Prüfung

Die Python- und JavaScript-Komponententests sind im Verzeichnis `tests` enthalten. Zusätzlich gibt es einen Oberflächentest und einen Test des lokalen Browsermodus. Eine reale Audiowiedergabe benötigt eine gültige YouTube-Music-Sitzung.


## Android Auto – interaktive Testansicht (1.2.3)

Öffne `app/web/android-auto-preview.html` im Browser oder wähle in YouSound
**Einstellungen → Android Auto → 9-Zoll-Vorschau öffnen**. Die Oberfläche ist
auf ein 16:9-Autodisplay ausgelegt und kann bei anderen Auflösungen skalieren.
Sie enthält scrollbare Playlists, große Schaltflächen, Wiedergabesteuerung
mit *Demo-Daten* und einen optionale Lyrics-Ansicht.

Die Lyrics-Anzeige lässt sich **nur im simulierten Standmodus** aktivieren.
Optional kann sie dort bei jedem neuen Titel das Cover automatisch ersetzen.
Der Hintergrund verwendet zu jedem Demo-Cover passende Farbwerte. Das sind
Demodaten; es wird keine Musik gestreamt und kein echtes Google-Konto verwendet.

Dies ist **keine Android-App/Android-Auto-APK** und keine Freigabe von Lyrics während
der Fahrt. Echte Android-Auto-Unterstützung benötigt Android Media3,
`MediaLibraryService` und `MediaSession` sowie von Android Auto freigegebene
Templates. Die Darstellung im Fahrzeug wird vom Host eingeschränkt.

Das YouSound-Logo wurde auf eine gut erkennbare einzelne Viertelnote vereinfacht
und wird im Header, im Fenster-Icon sowie im Tray des lokalen Dienstes verwendet.
