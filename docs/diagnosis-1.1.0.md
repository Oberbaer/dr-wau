# Dr. Wau 1.1.0 Diagnose und Abnahme

## Referenzfall und Ausgangslage

Die lesende Homey-Prüfung am 23. Dezember 2026 fand Development 1.0.0, `running`, Crash Counter 0. Gerätewache, alle drei Meldungsarten und Urlaub waren deaktiviert. Der Kontakt war weder direkt noch über seine Zone ausgeschlossen. Für ihn gab es keinen Warn- oder Zustelleintrag und nur einen gespeicherten Aktivitätsblock. Die alte Vorschau bewertete ihn als `event_only`.

Der Aqara-Kontakt war in Homey verfügbar und geschlossen. Die letzte Kontaktänderung war am 3. November 2026 um 17:41 Uhr. Der gespeicherte Batteriewert von 100 Prozent stammte vom 10. Juni 2023. Ein natives `lastSeenAt` fehlte. Das öffentlich dokumentierte Insights-API lieferte 50 Boolean-Rohereignisse mit zugehöriger Treiberherkunft und ohne aggregiertes Raster. Eine unabhängige Auswertung mit dem neuen Modell ergab 29 Aktivitätsblöcke und 15 aktive Tage. Nach einer beobachteten längsten jüngeren Ruhephase von rund 67 Stunden setzte das Modell eine konservative Prüfgrenze von rund 267 Stunden. Bei rund 50 Tagen ohne Kontaktänderung ergibt sich kritischer Prüfbedarf. Ein physischer Defekt und sein Auslöser bleiben offen.

## Diagnosegrenzen

- Die Kontaktstatistik bewertet abgeschlossene Ruhephasen zwischen Aktivitätsblöcken. Eine laufende Abweichung wird separat gemessen. Regelmäßige Nutzung kann ein enges Profil tragen. Für historisch häufig genutzte Kontakte mit unregelmäßigerem Verlauf gilt eine längere Prüfschwelle. Bei wenigen historischen Änderungen bleibt die Bewertung offen. Natives Lebenszeichen, Kontaktänderung und Zeitstempel des Batteriewerts sind getrennte Belege. Aggregierte Insights-Daten werden verworfen. Pro Geräteprüfung sind maximal 24 Detailabfragen mit drei gleichzeitigen Anfragen vorgesehen.
- Eine Messgröße kann trotz frischer anderer Messwerte oder eines Lebenszeichens alt sein. Konstante Werte sind möglich. Bereichsgrenzen folgen physikalischen Grenzen und vorhandener Capability-Metadaten. Sprünge werden nur aus datierten Änderungen berechnet. Die Batterielaufzeit ist eine optionale Schätzung aus mindestens vier passenden, mindestens sieben Tage umfassenden Stichproben mit stetigem Rückgang. Eine bis dahin ausgebliebene Batteriemeldung bestätigt keinen Hardwaredefekt.
- Aktivierte Gerätewache prüft Automation Health zusätzlich ungefähr täglich. Eine vollständige erfolgreiche Analyse bildet die Basis für Vergleiche. Deaktivierte ALT_-Flows bleiben als Einzelbefunde sichtbar und zählen bei ihren Flow-Befunden informativ. Die Flow-Analyse beschreibt Konfiguration und Abhängigkeiten. Sie löst keine Flows aus.
- Der [lokale Homey Flow Manager](https://athombv.github.io/node-homey-api/HomeyAPIV3Local.ManagerFlow.html) veröffentlicht im geprüften SDK keinen allgemeinen Verlauf von Flow-Ausführungen oder Geräteschreibfehlern. [ManagerNotifications](https://athombv.github.io/node-homey-api/HomeyAPIV3Local.ManagerNotifications.html) bietet im Web API das Lesen der Notifications, liefert aber keinen allgemeinen strukturierten Ausführungs- oder Fehlerverlauf. Dr. Wau leitet aus Meldungstexten keine angeblichen Ausführungsfehler ab. Nachgewiesene App-Abstürze kommen aus App-Status und Zählern. Die App listet verfügbare Ressourcen aus [ManagerSystem](https://athombv.github.io/node-homey-api/HomeyAPIV3Local.ManagerSystem.html) und eigene Prozesswerte. Fehlende Werte bleiben offen.
- Eine Zustandserwartung benötigt explizit gewählte Geräte und Capabilities, vergleichbare Werte, gültige Zeitstempel und eine Wartezeit. Gleichzeitige Auffälligkeiten derselben App oder vergleichbarer Sensoren sind Hinweise auf mögliche gemeinsame Ursachen. Im Backup Center ist die erfolgreiche Übertragung ein historischer Beleg zur Erreichbarkeit. Die Diagnoseansicht führt keine zusätzliche Übertragung oder Wiederherstellung aus.
- Warnungen können erst über aktivierte Kanäle versendet werden. Neue kritische Flow-Meldungen und Tages- oder Wochenübersichten sind gesondert aktivierbar. Fehlgeschlagene Kanäle bleiben getrennt von erfolgreichen Zustellungen. Der 02:02-Zeitplan läuft unabhängig von der Gerätewache.

## Gemeinsame manuelle Abnahme

1. Homey öffnen und **Dr. Wau → Konfigurieren → Übersicht** wählen. Licht- und Dunkelmodus sowie die Darstellung am Smartphone prüfen.
2. Den kritischen Aqara-Prüfhinweis öffnen und Kontaktzeit, vorhandene Batteriemeldung und fehlendes natives Lebenszeichen vergleichen. Die physische Prüfung des Sensors erfolgt separat.
3. Einen gruppierten Gerätebefund öffnen, seine betroffenen Flows mit **Automation Health** vergleichen und die Zustände **Bestätigt** und **Beobachten** bei einem passenden Fall prüfen.
4. Kanäle, Empfänger und letzten Zustellstatus in der **Gerätewache** prüfen. Eine echte Testmeldung bleibt einer bewusst ausgewählten Route vorbehalten.
5. Im **Backup Center** den Erfolg des nächsten regulären Laufs um 02:02 mit der Übersicht vergleichen.

## Lokale Validierung

`npm ci`, 284 Tests, Publish-Validierung und Homey-Build erfolgreich. Die synthetische Aqara-Regression prüft 50 Tage Inaktivität bei gespeichertem 100-Prozent-Wert ohne natives Lebenszeichen. Dazu kommen gezielte Fälle für seltene Nutzung, Urlaub, App-Neustart, Zustellung und Recovery, einzelne alte oder unplausible Messwerte, Batteriealarm, gruppierte Flows und fehlgeschlagene Sicherungen.

Das Lockfile aktualisiert die kompatiblen Patchstände von `ws` und `semver`. Der npm-Laufzeitaudit meldet weiter vier moderate Einträge in der bestehenden `homey-api`-Abhängigkeitskette. Das Installationspaket nutzt den Homey-CLI-Build ohne Entwicklungsabhängigkeiten.
