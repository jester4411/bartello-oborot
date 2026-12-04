// Один и тот же экспорт используется страницей и проверкой сохранённого XLSX.
export function buildMtsWorkbook(report, XLSX) {
    const workbook = XLSX.utils.book_new();
    const theater = report.kind === 'theaters';
    const sheet = XLSX.utils.aoa_to_sheet([report.columns, ...report.rows], { cellDates: false });
    const widths = theater ? [18, 17, 34, 17, 25, 20, 26, 18, 29, 27] : [18, 17, 34, 17, 25, 20, 26, 18, 22, 29, 27];
    sheet['!cols'] = widths.map(wch => ({ wch }));
    sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ r: 0, c: 0 }, { r: report.rows.length, c: report.columns.length - 1 }) };
    for (let r = 1; r <= report.rows.length; r++) {
        for (const c of theater ? [4, 5, 6, 9] : [4, 5, 6, 8, 10]) {
            const cell = sheet[XLSX.utils.encode_cell({ r, c })];
            if (cell?.t === 'n') cell.z = '#,##0.00';
        }
        const cell = sheet[XLSX.utils.encode_cell({ r, c: 7 })];
        if (cell?.t === 'n') cell.z = '0.00%';
    }
    XLSX.utils.book_append_sheet(workbook, sheet, theater ? 'Театры' : 'МТС');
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
