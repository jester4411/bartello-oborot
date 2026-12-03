// Один и тот же экспорт используется страницей и проверкой сохранённого XLSX.
export function buildMtsWorkbook(report, XLSX) {
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([report.columns, ...report.rows], { cellDates: false });
    sheet['!cols'] = [18, 17, 34, 17, 25, 20, 26, 18, 22, 29, 27].map(wch => ({ wch }));
    sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ r: 0, c: 0 }, { r: report.rows.length, c: 10 }) };
    for (let r = 1; r <= report.rows.length; r++) {
        for (const c of [4, 5, 6, 8, 10]) {
            const cell = sheet[XLSX.utils.encode_cell({ r, c })];
            if (cell?.t === 'n') cell.z = '#,##0.00';
        }
        const cell = sheet[XLSX.utils.encode_cell({ r, c: 7 })];
        if (cell?.t === 'n') cell.z = '0.00%';
    }
    XLSX.utils.book_append_sheet(workbook, sheet, 'МТС');
    // Предупреждения остаются с выгрузкой, если её передадут без страницы отчёта.
    if (report.warnings.length) {
        const warnings = XLSX.utils.aoa_to_sheet([
            ['Заведение', 'place_id', 'Причина отсутствия комиссии', 'Строк без комиссии'],
            ...report.warnings.map(item => [item.name, item.placeId, item.reason, item.rowCount])
        ]);
        warnings['!cols'] = [{ wch: 36 }, { wch: 15 }, { wch: 76 }, { wch: 24 }];
        XLSX.utils.book_append_sheet(workbook, warnings, 'Уведомления');
    }
    return workbook;
}
