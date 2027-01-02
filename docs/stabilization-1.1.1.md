# Dr. Wau 1.1.1 Stabilisierung

## Beobachtung auf Homey

Die fünf Speicherwarnungen vom 23. Dezember 2026 lagen im Zeitfenster nach Installation und während der lesenden Abnahme. Im selben App-Prozess wurde kein Backup gestartet. Für die damaligen Warnungen liegt keine Zuordnung zu einer einzelnen Funktion und kein Stacktrace vor.

Am 25. Dezember reproduzierte ein lesender Abruf der Automation-Health-Vorschau unter 1.1.0 HTTP 500. Unmittelbar danach meldete Homey den App-Zustand `crashed` und erhöhte den Crash Counter von 0 auf 1. Vor dem Abruf war der App-Heap bei rund 15,7 MiB. Der letzte reguläre Backup-Lauf um 02:02 Uhr war zuvor im ersten Versuch erfolgreich und wurde um 02:03 Uhr abgeschlossen. Die Diagnose hatte vor dem Scan zwei Speicherwarnungen im aktuellen Prozess aufgezeichnet.

## Technische Ursache und Korrektur

- Der Ressourcenteil des Scans rief `process.memoryUsage()` direkt auf. Homeys eingeschränkte Laufzeit kann die RSS-Abfrage verweigern. Der lokal reproduzierte `EPERM` brach 1.1.0 an dieser Stelle vollständig ab. 1.1.1 nutzt den vorhandenen V8-Heap-Fallback der Backup-Diagnose und behandelt fehlende CPU-, Uptime- und Systemmesswerte einzeln als nicht verfügbar.
- 1.1.0 las mehrere Inventare parallel, hielt beide vollständigen Flow-Graphen gleichzeitig im Heap und erlaubte parallele Arbeit zwischen Flow-Scan und Gerätewache. 1.1.1 übernimmt den erprobten Streaming-Reader des Backup Centers. Je Flow bleiben der Graph, verwendete IDs und alle für Befunde ausgewerteten Referenzen erhalten. Andere große Argumentwerte und SDK-Kopien verbleiben nicht im Scan-Snapshot. Die Regression vergleicht Befunde, Score und Geräteabhängigkeiten vor und nach der Verdichtung.
- Frische Diagnoseabrufe aktualisieren die SDK-Objektcaches nicht. Gleichzeitige Abrufe desselben Diagnose-Views teilen sich die laufende Arbeit, unterschiedliche schwere Diagnosen laufen nacheinander. Insights bleiben auf 24 Abfragen pro Gerätebewertung begrenzt und laufen mit höchstens zwei gleichzeitigen Anfragen. Abweichungsbewertung und Rohereignisprüfung bleiben erhalten.
- Die Diagnose protokolliert Heap-Stichproben zu Beginn, nach dem Inventar, nach den Flows und am Ende. Diese sind Phasenwerte und bilden keinen kontinuierlichen Höchstwert ab. Ein Kurztest mit deaktivierter Gerätewache kann periodische Last und den nächsten Backup-Lauf der neuen Version nicht abdecken.

## Lesende Abnahme

Für die Development-Installation werden Archiv, Commit und bestehende App-Einstellungen geprüft. Anschließend werden drei aufeinanderfolgende vollständige `GET /scan/preview` mit Heap-Stichproben, Crash Counter und fehlenden Quellen protokolliert. Der UI-Datenendpunkt `/watchdog` bestätigt die Gerätewache und den kritischen Aqara-Prüfhinweis. Der produktive Backup-Zeitplan um 02:02 Uhr sowie Empfänger, Lernhistorien und Warnzustände werden vor und nach der Installation verglichen. Die manuelle Sichtprüfung erfolgt an der Homey-Oberfläche durch den Nutzer.
